// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IStockToken} from "./interfaces/IStockToken.sol";
import {IUniswapV3PoolMinimal} from "./interfaces/IUniswapV3PoolMinimal.sol";

/// @title VeilstopEscrow
/// @notice Escrow for private stop-loss, take-profit, trailing stop, OCO bracket and buy orders on Robinhood
/// Chain Stock Tokens. The trigger price or trail, order kind and slippage stay hidden behind a commitment
/// until the agent executes. Whether an order sells or buys is public, because the escrowed asset shows it.
/// @dev The agent cannot execute early or at a bad price. On every execution the contract itself checks
/// the commitment, a fresh Chainlink price, the trigger condition against that price, the pool price band,
/// and a minimum output derived from the Chainlink price. Owners can cancel and withdraw at any time,
/// including while the contract is paused. Once an order has expired anyone can close it with
/// closeExpired, which returns the escrowed asset to the order's owner. A change to an existing market or
/// to the agent waits changeDelay after it is queued, so owners see it coming and can cancel first.
contract VeilstopEscrow is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Order kind that sells when the price falls to or below the trigger.
    uint8 public constant KIND_STOP_LOSS = 0;
    /// @notice Order kind that sells when the price rises to or above the trigger.
    uint8 public constant KIND_TAKE_PROFIT = 1;
    /// @notice Order kind that sells when the price falls trailBps or more below its highest Chainlink
    /// round since the order was created.
    uint8 public constant KIND_TRAILING_STOP = 2;
    /// @notice Buy order kind that buys when the price falls to or below the trigger (a hidden limit buy).
    uint8 public constant KIND_BUY_LIMIT = 3;
    /// @notice Buy order kind that buys when the price rises to or above the trigger (a hidden buy stop).
    uint8 public constant KIND_BUY_STOP = 4;
    /// @notice Basis point denominator.
    uint256 public constant BPS = 10_000;
    /// @notice Longest allowed order lifetime.
    uint256 public constant MAX_ORDER_DURATION = 365 days;
    /// @notice Domain tag mixed into every commitment. Version 2 adds trailBps.
    bytes32 public constant COMMITMENT_TAG = keccak256("Veilstop.OrderCommitment.v2");
    /// @notice Longest wait the deployer may set between queueing and applying an admin change.
    uint256 public constant MAX_CHANGE_DELAY = 30 days;
    /// @notice How long a queued change stays appliable once its wait is over. After that it lapses and
    /// must be queued again, so an old queued change cannot be applied by surprise.
    uint256 public constant CHANGE_GRACE_PERIOD = 7 days;

    /// @dev Uniswap v3 TickMath bounds, used as swap price limits so the price check stays with minOut.
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// @notice Lifecycle of an order. Expiry is derived from the timestamp and is not a stored status.
    enum Status {
        None,
        Open,
        Executed,
        Cancelled
    }

    /// @notice Parameters that stay private until execution.
    /// @param kind KIND_STOP_LOSS, KIND_TAKE_PROFIT or KIND_TRAILING_STOP on a sell order, KIND_BUY_LIMIT or
    /// KIND_BUY_STOP on a buy order.
    /// @param triggerPrice Trigger in feed units (8 decimals on Robinhood Chain equity feeds), per token.
    /// Zero for a trailing stop.
    /// @param slippageBps Largest accepted shortfall of the output against the Chainlink value.
    /// @param trailBps Trailing distance below the peak, from 1 to 9999. Zero for the other kinds.
    struct OrderParams {
        uint8 kind;
        uint256 triggerPrice;
        uint16 slippageBps;
        uint16 trailBps;
    }

    /// @notice An escrowed order. A bracket holds two commitments and closes when either one executes.
    /// @dev startFeed and startRound anchor the peak of a trailing stop: the market's feed at creation and
    /// its latest round then. createdAt is the fallback anchor once the market has moved to another feed.
    /// All three are stored for every order, so they do not tell which kind an order is. maxSlippageBps is
    /// the market's slippage limit at creation, so a later change of the limit never strands an open
    /// order. A sell order escrows `amount` of `token`, a buy order (`buy` true) escrows `amount` of USDG
    /// to buy `token`.
    struct Order {
        address owner;
        uint64 expiry;
        Status status;
        bool buy;
        address token;
        uint64 createdAt;
        uint16 maxSlippageBps;
        address startFeed;
        uint80 startRound;
        uint256 amount;
        bytes32 commitmentA;
        bytes32 commitmentB;
    }

    /// @notice Per-token market configuration set by the contract owner.
    struct MarketConfig {
        bool enabled;
        bool checkOraclePaused;
        bool tokenIsToken0;
        uint8 feedDecimals;
        uint32 maxStaleness;
        uint16 maxDeviationBps;
        uint16 maxSlippageBps;
        address feed;
        address pool;
        uint256 priceScale;
    }

    /// @notice Owner input for setMarket.
    struct MarketInput {
        address feed;
        address pool;
        uint32 maxStaleness;
        uint16 maxDeviationBps;
        uint16 maxSlippageBps;
        bool checkOraclePaused;
    }

    /// @notice A queued change to an existing market. readyAt is zero when nothing is queued.
    struct PendingMarket {
        MarketInput input;
        uint64 readyAt;
    }

    /// @notice A queued agent change. readyAt is zero when nothing is queued.
    struct PendingAgent {
        address agent;
        uint64 readyAt;
    }

    /// @notice Prices and amounts of one execution, emitted for post-trade transparency.
    /// @dev peakRoundId and peakPrice are the feed round a trailing stop measured from, zero otherwise.
    struct ExecutionReport {
        bytes32 commitment;
        uint256 feedPrice;
        uint256 feedUpdatedAt;
        uint256 poolPrice;
        uint256 minOut;
        uint256 amountOut;
        uint80 peakRoundId;
        uint256 peakPrice;
    }

    /// @notice Owner-set exposure limits for one side of one market, in the asset that side escrows
    /// (the Stock Token for sell orders, USDG for buy orders). Zero closes the side to new orders.
    /// @param maxOrder Largest amount one order may escrow, inclusive.
    /// @param maxOpen Largest total the side's open orders may escrow, inclusive. Expired orders count
    /// until they are cancelled or closed with closeExpired.
    /// @param minOrder Smallest amount one order may escrow, inclusive. Zero allows any amount above
    /// zero. It makes every order cost real capital, so dust orders cannot buy agent fills for free.
    struct SideCaps {
        uint128 maxOrder;
        uint128 maxOpen;
        uint128 minOrder;
    }

    /// @notice Limits and the escrowed amounts they bound, for frontends.
    struct MarketCaps {
        SideCaps sell;
        SideCaps buy;
        uint256 openSell;
        uint256 openBuy;
    }

    /// @notice Read-only market state for frontends and the agent. Never reverts on a bad feed.
    struct MarketStatus {
        bool enabled;
        bool feedOk;
        bool fresh;
        bool oraclePaused;
        bool withinBand;
        uint256 feedPrice;
        uint256 feedUpdatedAt;
        uint256 poolPrice;
        uint256 deviationBps;
    }

    /// @notice The quote token every sell order sells into and every buy order pays with (USDG).
    IERC20 public immutable usdg;
    /// @notice Decimals of the quote token.
    uint8 public immutable usdgDecimals;
    /// @notice Seconds between queueing a change to an existing market or to the agent and applying it.
    uint256 public immutable changeDelay;

    /// @notice The only address allowed to execute orders (the agent's derived EVM address).
    address public agent;
    /// @notice ID the next created order receives.
    uint256 public nextOrderId = 1;

    mapping(uint256 orderId => Order) internal _orders;
    mapping(address token => MarketConfig) internal _markets;
    mapping(address token => SideCaps) internal _sellCaps;
    mapping(address token => SideCaps) internal _buyCaps;
    mapping(address token => PendingMarket) internal _pendingMarkets;
    PendingAgent internal _pendingAgent;
    /// @notice Stock Token held for open sell orders of each market, expired ones included until they
    /// are cancelled or closed with closeExpired.
    mapping(address token => uint256) public openSell;
    /// @notice USDG held for open buy orders of each market, expired ones included until they are
    /// cancelled or closed with closeExpired.
    mapping(address token => uint256) public openBuy;

    address private transient _activePool;
    address private transient _activeToken;
    uint256 private transient _activeAmount;

    /// @notice Emitted when an order or bracket is created. No trigger data is included. `buy` tells
    /// whether `amount` is USDG to spend on `token` or `token` to sell.
    event OrderCreated(
        uint256 indexed orderId,
        address indexed owner,
        address indexed token,
        uint256 amount,
        bytes32 commitmentA,
        bytes32 commitmentB,
        uint64 expiry,
        bool buy
    );
    /// @notice Emitted when an order leaves escrow without a fill: cancelled by its owner, or closed after
    /// expiry with closeExpired. `owner` is always the order's owner, who received `amount`.
    event OrderCancelled(uint256 indexed orderId, address indexed owner, uint256 amount);
    /// @notice Emitted next to OrderCancelled when `by` closes an expired order with closeExpired.
    event ExpiredOrderClosed(uint256 indexed orderId, address indexed by);
    /// @notice Emitted on execution with the revealed parameters and the prices used.
    event OrderExecuted(
        uint256 indexed orderId,
        address indexed owner,
        address indexed token,
        OrderParams params,
        bytes32 salt,
        ExecutionReport report
    );
    /// @notice Emitted when the agent address changes.
    event AgentUpdated(address indexed previousAgent, address indexed newAgent);
    /// @notice Emitted when a market is configured or changed.
    event MarketUpdated(address indexed token, MarketConfig config);
    /// @notice Emitted when a market is disabled.
    event MarketDisabled(address indexed token);
    /// @notice Emitted when a disabled market is enabled again on its stored configuration.
    event MarketEnabled(address indexed token);
    /// @notice Emitted when the owner sets the exposure limits of a market.
    event CapsUpdated(address indexed token, SideCaps sell, SideCaps buy);
    /// @notice Emitted when a change to an existing market is queued. It can be applied from `readyAt`.
    event MarketChangeQueued(address indexed token, MarketInput input, uint64 readyAt);
    /// @notice Emitted when the owner drops a queued market change.
    event MarketChangeCancelled(address indexed token);
    /// @notice Emitted when an agent change is queued. It can be applied from `readyAt`.
    event AgentChangeQueued(address indexed newAgent, uint64 readyAt);
    /// @notice Emitted when the owner drops a queued agent change.
    event AgentChangeCancelled(address indexed newAgent);

    error ZeroAddress();
    error NotAgent();
    error InvalidAmount();
    error InvalidExpiry();
    error InvalidCommitment();
    error MarketNotEnabled(address token);
    error InvalidMarketConfig();
    error NotOrderOwner();
    error OrderNotOpen(Status status);
    error OrderExpired(uint64 expiry);
    error CommitmentMismatch();
    error InvalidKind(uint8 kind);
    error SlippageTooHigh(uint16 slippageBps, uint16 maxSlippageBps);
    error InvalidPrice();
    error StalePrice(uint256 updatedAt, uint256 maxStaleness);
    error OraclePaused();
    error TriggerNotMet(uint256 feedPrice, uint256 triggerPrice);
    error InvalidTrail(uint256 triggerPrice, uint16 trailBps);
    error InvalidPeakRound(uint80 roundId);
    error TrailNotMet(uint256 feedPrice, uint256 peakPrice, uint16 trailBps);
    error PoolDeviation(uint256 poolPrice, uint256 feedPrice);
    error SlippageExceeded(uint256 amountOut, uint256 minOut);
    error UnexpectedCallback();
    error IncompleteSwap(uint256 spent, uint256 expected);
    error TransferAmountMismatch(uint256 received, uint256 expected);
    error OrderTooLarge(uint256 amount, uint256 maxOrder);
    /// @notice The order escrows less than the side's minOrder.
    /// @param amount Amount the order tried to escrow.
    /// @param minOrder Smallest amount the side accepts.
    error OrderTooSmall(uint256 amount, uint256 minOrder);
    error CapReached(uint256 openAfter, uint256 maxOpen);
    error InvalidCaps();
    /// @notice setMarket was called for a token whose market already exists. Use queueMarket.
    /// @param token Stock Token address.
    error MarketAlreadySet(address token);
    /// @notice enableMarket was called for a market that is already enabled.
    /// @param token Stock Token address.
    error MarketAlreadyEnabled(address token);
    /// @notice renounceOwnership is disabled (audit F9-04).
    error RenounceDisabled();
    /// @notice Nothing is queued to apply or cancel.
    error NoPendingChange();
    /// @notice The queued change is still waiting.
    /// @param readyAt First second in which it can be applied.
    error ChangeNotReady(uint64 readyAt);
    /// @notice The queued change was not applied within CHANGE_GRACE_PERIOD of readyAt.
    /// @param lapsedAt Last second in which it could have been applied.
    error ChangeLapsed(uint256 lapsedAt);
    /// @notice The constructor got a delay above MAX_CHANGE_DELAY.
    error InvalidDelay();
    /// @notice closeExpired was called while the order can still execute.
    /// @param expiry Last second in which the order can execute.
    error OrderNotExpired(uint64 expiry);

    /// @notice Deploys the escrow.
    /// @param initialOwner Admin of markets, agent and pause switch.
    /// @param usdg_ Quote token every order sells into.
    /// @param agent_ Initial executor address.
    /// @param changeDelay_ Seconds a change to an existing market or to the agent waits after it is
    /// queued, at most MAX_CHANGE_DELAY. It cannot change later.
    constructor(address initialOwner, address usdg_, address agent_, uint256 changeDelay_) Ownable(initialOwner) {
        if (usdg_ == address(0) || agent_ == address(0)) revert ZeroAddress();
        if (changeDelay_ > MAX_CHANGE_DELAY) revert InvalidDelay();
        usdg = IERC20(usdg_);
        usdgDecimals = IERC20Metadata(usdg_).decimals();
        changeDelay = changeDelay_;
        agent = agent_;
        emit AgentUpdated(address(0), agent_);
    }

    // ---------------------------------------------------------------------------------------------
    // User functions
    // ---------------------------------------------------------------------------------------------

    /// @notice Escrows `amount` of `token` behind one private stop-loss or take-profit commitment.
    /// @dev The caller must approve the escrow first. Build the commitment with computeCommitment.
    /// @param token Stock Token to protect. Its market must be enabled.
    /// @param amount Token amount to escrow and later sell.
    /// @param commitment Hash of the private parameters and a random 32-byte salt.
    /// @param expiry Timestamp after which the order can no longer execute.
    /// @return orderId ID of the new order.
    function createOrder(address token, uint256 amount, bytes32 commitment, uint64 expiry)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 orderId)
    {
        orderId = _create(token, amount, commitment, bytes32(0), expiry, false);
    }

    /// @notice Escrows `usdgAmount` of USDG behind one private buy commitment (KIND_BUY_LIMIT or
    /// KIND_BUY_STOP). When it executes, the whole amount is spent on `token`, which goes to the owner.
    /// @dev The caller must approve the escrow for USDG first. Build the commitment with computeCommitment,
    /// using `usdgAmount` as the amount.
    /// @param token Stock Token to buy. Its market must be enabled.
    /// @param usdgAmount USDG amount to escrow and later spend.
    /// @param commitment Hash of the private parameters and a random 32-byte salt.
    /// @param expiry Timestamp after which the order can no longer execute.
    /// @return orderId ID of the new order.
    function createBuyOrder(address token, uint256 usdgAmount, bytes32 commitment, uint64 expiry)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 orderId)
    {
        orderId = _create(token, usdgAmount, commitment, bytes32(0), expiry, true);
    }

    /// @notice Escrows one deposit behind two commitments (an OCO bracket). Executing either closes both.
    /// @param token Stock Token to protect. Its market must be enabled.
    /// @param amount Token amount to escrow and later sell.
    /// @param commitmentA First private leg, usually the stop-loss.
    /// @param commitmentB Second private leg, usually the take-profit.
    /// @param expiry Timestamp after which neither leg can execute.
    /// @return orderId ID of the new bracket.
    function createBracket(address token, uint256 amount, bytes32 commitmentA, bytes32 commitmentB, uint64 expiry)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 orderId)
    {
        if (commitmentB == bytes32(0) || commitmentA == commitmentB) revert InvalidCommitment();
        orderId = _create(token, amount, commitmentA, commitmentB, expiry, false);
    }

    /// @notice Cancels an open order and returns the escrowed tokens (USDG for a buy order) to its owner.
    /// @dev Works while paused, after expiry and when the market is disabled, so funds can always leave.
    /// @param orderId Order to cancel.
    function cancelOrder(uint256 orderId) external nonReentrant {
        Order storage order = _orders[orderId];
        if (order.owner != msg.sender) revert NotOrderOwner();
        if (order.status != Status.Open) revert OrderNotOpen(order.status);
        order.status = Status.Cancelled;
        uint256 amount = order.amount;
        _release(order.token, order.buy, amount);
        IERC20 asset = order.buy ? usdg : IERC20(order.token);
        asset.safeTransfer(msg.sender, amount);
        emit OrderCancelled(orderId, msg.sender, amount);
    }

    /// @notice Closes an expired open order and returns the escrowed tokens (USDG for a buy order) to the
    /// order's owner. Anyone may call it, and the caller never receives anything. The amount leaves the
    /// market's open total, so expired orders cannot keep the open cap full.
    /// @dev An order can execute while block.timestamp <= expiry (execute reverts OrderExpired after
    /// that) and can be closed here only once block.timestamp > expiry, so at any second it is either
    /// executable or closable, never both and never neither. Works while paused and when the market is
    /// disabled, like cancelOrder. The status becomes Cancelled and OrderCancelled is emitted with the
    /// order's owner, exactly as on a cancel, so readers that treat Cancelled as closed need no change.
    /// ExpiredOrderClosed names the caller.
    /// @param orderId Order to close.
    function closeExpired(uint256 orderId) external nonReentrant {
        Order storage order = _orders[orderId];
        if (order.status != Status.Open) revert OrderNotOpen(order.status);
        if (block.timestamp <= order.expiry) revert OrderNotExpired(order.expiry);
        order.status = Status.Cancelled;
        address orderOwner = order.owner;
        uint256 amount = order.amount;
        _release(order.token, order.buy, amount);
        IERC20 asset = order.buy ? usdg : IERC20(order.token);
        asset.safeTransfer(orderOwner, amount);
        emit OrderCancelled(orderId, orderOwner, amount);
        emit ExpiredOrderClosed(orderId, msg.sender);
    }

    // ---------------------------------------------------------------------------------------------
    // Agent function
    // ---------------------------------------------------------------------------------------------

    /// @notice Executes a stop-loss, take-profit or buy leg by revealing its parameters. Only the agent may
    /// call it.
    /// @dev Reverts unless the commitment matches, the order is open and unexpired, the kind belongs to the
    /// order's side, the Chainlink price is fresh, the trigger is met on that price, the pool price is inside
    /// the band and the swap pays at least the minimum output. Proceeds go straight to the order owner.
    /// Trailing stops use executeTrailing.
    /// @param orderId Order to execute.
    /// @param params Revealed private parameters of one leg.
    /// @param salt Salt used in the commitment.
    /// @return amountOut USDG (sell) or Stock Token (buy) received by the order owner.
    function execute(uint256 orderId, OrderParams calldata params, bytes32 salt)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 amountOut)
    {
        if (params.kind == KIND_TRAILING_STOP) revert InvalidKind(params.kind);
        return _execute(orderId, params, salt, 0);
    }

    /// @notice Executes a trailing stop leg by revealing its parameters and naming its peak round.
    /// Only the agent may call it.
    /// @dev Same checks as execute, with the trigger replaced by the trail check: the fresh Chainlink price
    /// must be at least trailBps below the price of `peakRoundId`, a round of the market's feed published
    /// since the order was created: in the phase of the order's startRound (the latest round at creation)
    /// a round whose id is at least startRound, in a later phase or on a feed the market moved to after
    /// creation a round published after the creation second. A sale therefore happens only if the true
    /// peak since creation, which is at least that round's price, has been left behind by the trail. The
    /// agent names the highest such round it knows.
    /// @param orderId Order to execute.
    /// @param params Revealed private parameters of one leg, kind KIND_TRAILING_STOP.
    /// @param salt Salt used in the commitment.
    /// @param peakRoundId Feed round the trail is measured from.
    /// @return amountOut USDG received by the order owner.
    function executeTrailing(uint256 orderId, OrderParams calldata params, bytes32 salt, uint80 peakRoundId)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 amountOut)
    {
        if (params.kind != KIND_TRAILING_STOP) revert InvalidKind(params.kind);
        return _execute(orderId, params, salt, peakRoundId);
    }

    /// @dev Shared body of execute and executeTrailing. peakRoundId is ignored for the other kinds.
    function _execute(uint256 orderId, OrderParams calldata params, bytes32 salt, uint80 peakRoundId)
        internal
        returns (uint256 amountOut)
    {
        if (msg.sender != agent) revert NotAgent();
        Order storage order = _orders[orderId];
        if (order.status != Status.Open) revert OrderNotOpen(order.status);
        if (block.timestamp > order.expiry) revert OrderExpired(order.expiry);

        ExecutionReport memory report;
        report.commitment = computeCommitment(order.owner, order.token, order.amount, order.expiry, params, salt);
        if (report.commitment != order.commitmentA && report.commitment != order.commitmentB) {
            revert CommitmentMismatch();
        }

        _checkSide(order.buy, params.kind);

        address token = order.token;
        MarketConfig memory market = _markets[token];
        if (!market.enabled) revert MarketNotEnabled(token);
        if (params.slippageBps > order.maxSlippageBps) {
            revert SlippageTooHigh(params.slippageBps, order.maxSlippageBps);
        }

        (report.feedPrice, report.feedUpdatedAt) = _freshPrice(token, market);
        if (params.kind == KIND_TRAILING_STOP) {
            report.peakRoundId = peakRoundId;
            report.peakPrice =
                _peakPrice(market.feed, order.startFeed, order.startRound, order.createdAt, peakRoundId);
            _checkTrail(params, report.feedPrice, report.peakPrice);
        } else {
            _checkTrigger(params, report.feedPrice);
        }

        report.poolPrice = _poolPrice(market);
        if (_deviationBps(report.poolPrice, report.feedPrice) > market.maxDeviationBps) {
            revert PoolDeviation(report.poolPrice, report.feedPrice);
        }

        report.minOut = order.buy
            ? minOutForBuy(order.amount, report.feedPrice, params.slippageBps, market.priceScale)
            : minOutFor(order.amount, report.feedPrice, params.slippageBps, market.priceScale);

        order.status = Status.Executed;
        _release(token, order.buy, order.amount);
        report.amountOut = _swap(token, market, order.amount, order.owner, order.buy);
        if (report.amountOut < report.minOut) revert SlippageExceeded(report.amountOut, report.minOut);

        emit OrderExecuted(orderId, order.owner, token, params, salt, report);
        return report.amountOut;
    }

    /// @notice Uniswap v3 swap callback. Pays the pool the escrowed input (Stock Token or USDG) of the swap
    /// in progress.
    /// @dev Accepts calls only from the pool of the swap that execute started.
    /// @param amount0Delta Pool token0 delta.
    /// @param amount1Delta Pool token1 delta.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address pool = _activePool;
        if (pool == address(0) || msg.sender != pool) revert UnexpectedCallback();
        int256 owed = amount0Delta > 0 ? amount0Delta : amount1Delta;
        if (owed <= 0) revert UnexpectedCallback();
        // casting to 'uint256' is safe because owed is positive
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amountOwed = uint256(owed);
        if (amountOwed > _activeAmount) revert UnexpectedCallback();
        IERC20(_activeToken).safeTransfer(pool, amountOwed);
    }

    // ---------------------------------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------------------------------

    /// @notice Queues a new executor address. It takes effect through applyAgent once changeDelay has
    /// passed, so owners can cancel their orders before another executor can fill them. Queueing again
    /// replaces the queued change and restarts the wait.
    /// @param newAgent New agent address.
    function queueAgent(address newAgent) external onlyOwner {
        if (newAgent == address(0)) revert ZeroAddress();
        uint64 readyAt = SafeCast.toUint64(block.timestamp + changeDelay);
        _pendingAgent = PendingAgent({agent: newAgent, readyAt: readyAt});
        emit AgentChangeQueued(newAgent, readyAt);
    }

    /// @notice Applies the queued agent change once its wait is over and before it lapses.
    function applyAgent() external onlyOwner {
        PendingAgent memory pending = _pendingAgent;
        _checkReady(pending.readyAt);
        delete _pendingAgent;
        emit AgentUpdated(agent, pending.agent);
        agent = pending.agent;
    }

    /// @notice Drops the queued agent change.
    function cancelAgentChange() external onlyOwner {
        address queued = _pendingAgent.agent;
        if (_pendingAgent.readyAt == 0) revert NoPendingChange();
        delete _pendingAgent;
        emit AgentChangeCancelled(queued);
    }

    /// @notice Configures the market of a Stock Token that has no market yet and enables it at once.
    /// No order can exist on a token before its market, so this needs no wait. Every later change goes
    /// through queueMarket.
    /// @dev The pool must pair `token` with USDG. When checkOraclePaused is set the token must expose
    /// oraclePaused(), which this call reads once to prove it. Both sides stay closed to new orders until
    /// setCaps.
    /// @param token Stock Token address.
    /// @param input Feed, pool and limits.
    function setMarket(address token, MarketInput calldata input) external onlyOwner {
        if (_markets[token].feed != address(0)) revert MarketAlreadySet(token);
        MarketConfig memory config = _marketConfig(token, input);
        _markets[token] = config;
        emit MarketUpdated(token, config);
    }

    /// @notice Queues a new configuration for an existing market. It also enables a disabled market once
    /// applied. The input is checked now and again when it is applied. Queueing again replaces the queued
    /// change and restarts the wait.
    /// @dev A new feed or pool decides the fill price of every open order on the market, so it waits
    /// changeDelay. Open trailing stops created against an earlier feed measure their peak only from
    /// rounds published after their creation second.
    /// @param token Stock Token address. Its market must exist.
    /// @param input Feed, pool and limits.
    function queueMarket(address token, MarketInput calldata input) external onlyOwner {
        if (_markets[token].feed == address(0)) revert MarketNotEnabled(token);
        _marketConfig(token, input);
        uint64 readyAt = SafeCast.toUint64(block.timestamp + changeDelay);
        _pendingMarkets[token] = PendingMarket({input: input, readyAt: readyAt});
        emit MarketChangeQueued(token, input, readyAt);
    }

    /// @notice Applies the queued change of a market once its wait is over and before it lapses.
    /// @param token Stock Token address.
    function applyMarket(address token) external onlyOwner {
        PendingMarket memory pending = _pendingMarkets[token];
        _checkReady(pending.readyAt);
        MarketConfig memory config = _marketConfig(token, pending.input);
        delete _pendingMarkets[token];
        _markets[token] = config;
        emit MarketUpdated(token, config);
    }

    /// @notice Drops the queued change of a market.
    /// @param token Stock Token address.
    function cancelMarketChange(address token) external onlyOwner {
        if (_pendingMarkets[token].readyAt == 0) revert NoPendingChange();
        delete _pendingMarkets[token];
        emit MarketChangeCancelled(token);
    }

    /// @notice Sets the exposure limits of a market. New orders above `maxOrder`, below `minOrder`, or
    /// that would lift the side's escrowed total above `maxOpen`, revert. Zero on maxOrder and maxOpen
    /// closes that side to new orders.
    /// @dev Limits never block a cancel, a closeExpired or an execution, and changing one only affects
    /// new orders. A market starts with both sides closed until this is called. Reverts InvalidCaps when
    /// a side has maxOrder above maxOpen, or when an open side (maxOpen above zero) has minOrder above
    /// maxOrder, since no order could pass both bounds.
    /// @param token Stock Token address. Its market must be configured with setMarket.
    /// @param sell Limits for sell orders, in Stock Token base units.
    /// @param buy Limits for buy orders, in USDG base units.
    function setCaps(address token, SideCaps calldata sell, SideCaps calldata buy) external onlyOwner {
        if (_markets[token].feed == address(0)) revert MarketNotEnabled(token);
        if (!_validSideCaps(sell) || !_validSideCaps(buy)) revert InvalidCaps();
        _sellCaps[token] = sell;
        _buyCaps[token] = buy;
        emit CapsUpdated(token, sell, buy);
    }

    /// @notice Disables a market at once. New orders and executions stop, cancels keep working. enableMarket
    /// turns the same configuration back on, a different one goes through queueMarket.
    /// @param token Stock Token address.
    function disableMarket(address token) external onlyOwner {
        if (!_markets[token].enabled) revert MarketNotEnabled(token);
        _markets[token].enabled = false;
        emit MarketDisabled(token);
    }

    /// @notice Enables a disabled market again on the configuration it already had, with no wait.
    /// @dev The stored feed, pool and limits were already in force before the disable, so turning them
    /// back on brings no new price source and gives the owner nothing that pause and unpause do not.
    /// Without it, undoing a short disable would take changeDelay and push owners towards pause, which
    /// stops every market. A queued change stays queued and still waits.
    /// @param token Stock Token address. Its market must exist and be disabled.
    function enableMarket(address token) external onlyOwner {
        MarketConfig storage market = _markets[token];
        if (market.feed == address(0)) revert MarketNotEnabled(token);
        if (market.enabled) revert MarketAlreadyEnabled(token);
        market.enabled = true;
        emit MarketEnabled(token);
    }

    /// @notice Disabled. An escrow without an owner could never be unpaused, so a renounce on a paused
    /// escrow would stop creation and fills for good. Ownership moves only by the two-step handover.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    /// @notice Stops order creation and execution. Cancels keep working.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resumes order creation and execution.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Commitment for one private leg. Clients compute the same value off-chain.
    /// @dev Binds the chain, this escrow, the owner, the token, the amount and the expiry, so a copied
    /// commitment cannot be reused by another order.
    /// @param owner Order owner.
    /// @param token Stock Token address.
    /// @param amount Escrowed amount.
    /// @param expiry Order expiry.
    /// @param params Private parameters of the leg.
    /// @param salt Random 32-byte salt.
    /// @return The commitment hash.
    function computeCommitment(
        address owner,
        address token,
        uint256 amount,
        uint64 expiry,
        OrderParams calldata params,
        bytes32 salt
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                COMMITMENT_TAG,
                block.chainid,
                address(this),
                owner,
                token,
                amount,
                expiry,
                params.kind,
                params.triggerPrice,
                params.slippageBps,
                params.trailBps,
                salt
            )
        );
    }

    /// @notice Minimum USDG output for selling `amount` at `feedPrice` with `slippageBps`.
    /// @param amount Token amount in token units.
    /// @param feedPrice Price in feed units.
    /// @param slippageBps Accepted shortfall in basis points.
    /// @param priceScale 10 to the power of token decimals plus feed decimals minus USDG decimals.
    /// @return Minimum output in USDG units, rounded down.
    function minOutFor(uint256 amount, uint256 feedPrice, uint16 slippageBps, uint256 priceScale)
        public
        pure
        returns (uint256)
    {
        return Math.mulDiv(amount, feedPrice * (BPS - slippageBps), priceScale * BPS);
    }

    /// @notice Minimum Stock Token output for spending `usdgAmount` at `feedPrice` with `slippageBps`.
    /// @param usdgAmount USDG amount in USDG units.
    /// @param feedPrice Price in feed units, positive.
    /// @param slippageBps Accepted shortfall in basis points.
    /// @param priceScale 10 to the power of token decimals plus feed decimals minus USDG decimals.
    /// @return Minimum output in token units, rounded down.
    function minOutForBuy(uint256 usdgAmount, uint256 feedPrice, uint16 slippageBps, uint256 priceScale)
        public
        pure
        returns (uint256)
    {
        return Math.mulDiv(usdgAmount, priceScale * (BPS - slippageBps), feedPrice * BPS);
    }

    /// @notice Returns an order.
    /// @param orderId Order ID.
    /// @return The stored order.
    function getOrder(uint256 orderId) external view returns (Order memory) {
        return _orders[orderId];
    }

    /// @notice True when the order is open and its expiry has passed.
    /// @param orderId Order ID.
    /// @return Whether the order is expired.
    function isExpired(uint256 orderId) external view returns (bool) {
        Order storage order = _orders[orderId];
        return order.status == Status.Open && block.timestamp > order.expiry;
    }

    /// @notice Returns the market configuration of a token.
    /// @param token Stock Token address.
    /// @return The stored configuration.
    function getMarket(address token) external view returns (MarketConfig memory) {
        return _markets[token];
    }

    /// @notice Exposure limits of a market and the amounts escrowed against them.
    /// @param token Stock Token address.
    /// @return caps Sell and buy limits with the open totals.
    function getCaps(address token) external view returns (MarketCaps memory caps) {
        caps = MarketCaps({sell: _sellCaps[token], buy: _buyCaps[token], openSell: openSell[token], openBuy: openBuy[token]});
    }

    /// @notice The queued change of a market, if any.
    /// @param token Stock Token address.
    /// @return The queued input and the second it can be applied from (zero when nothing is queued).
    function getPendingMarket(address token) external view returns (PendingMarket memory) {
        return _pendingMarkets[token];
    }

    /// @notice The queued agent change, if any.
    /// @return The queued agent and the second it can be applied from (zero when nothing is queued).
    function getPendingAgent() external view returns (PendingAgent memory) {
        return _pendingAgent;
    }

    /// @notice Reads the gate state of a market without reverting.
    /// @param token Stock Token address.
    /// @return status Feed, freshness, pause and pool band state.
    function marketStatus(address token) external view returns (MarketStatus memory status) {
        MarketConfig memory market = _markets[token];
        status.enabled = market.enabled;
        if (market.feed == address(0)) return status;

        try IAggregatorV3(market.feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer > 0 && updatedAt <= block.timestamp) {
                status.feedOk = true;
                // casting to 'uint256' is safe because answer is positive
                // forge-lint: disable-next-line(unsafe-typecast)
                status.feedPrice = uint256(answer);
                status.feedUpdatedAt = updatedAt;
                status.fresh = block.timestamp - updatedAt <= market.maxStaleness;
            }
        } catch {}

        if (market.checkOraclePaused) {
            try IStockToken(token).oraclePaused() returns (bool paused) {
                status.oraclePaused = paused;
            } catch {
                status.oraclePaused = true;
            }
        }

        status.poolPrice = _poolPrice(market);
        if (status.feedOk) {
            status.deviationBps = _deviationBps(status.poolPrice, status.feedPrice);
            status.withinBand = status.deviationBps <= market.maxDeviationBps;
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _create(
        address token,
        uint256 amount,
        bytes32 commitmentA,
        bytes32 commitmentB,
        uint64 expiry,
        bool buy
    ) internal returns (uint256 orderId) {
        if (!_markets[token].enabled) revert MarketNotEnabled(token);
        if (amount == 0) revert InvalidAmount();
        if (commitmentA == bytes32(0)) revert InvalidCommitment();
        if (expiry <= block.timestamp || expiry > block.timestamp + MAX_ORDER_DURATION) revert InvalidExpiry();

        _reserve(token, buy, amount);
        _pull(buy ? usdg : IERC20(token), amount);

        orderId = nextOrderId++;
        Order storage order = _orders[orderId];
        order.owner = msg.sender;
        order.expiry = expiry;
        order.status = Status.Open;
        order.buy = buy;
        order.token = token;
        order.createdAt = uint64(block.timestamp);
        order.amount = amount;
        order.commitmentA = commitmentA;
        order.commitmentB = commitmentB;
        _anchor(order, _markets[token]);
        emit OrderCreated(orderId, msg.sender, token, amount, commitmentA, commitmentB, expiry, buy);
    }

    /// @dev Checks a new order against the side's limits and adds it to the side's escrowed total.
    function _reserve(address token, bool buy, uint256 amount) internal {
        SideCaps memory caps = buy ? _buyCaps[token] : _sellCaps[token];
        if (amount > caps.maxOrder) revert OrderTooLarge(amount, caps.maxOrder);
        if (amount < caps.minOrder) revert OrderTooSmall(amount, caps.minOrder);
        uint256 openAfter = (buy ? openBuy[token] : openSell[token]) + amount;
        if (openAfter > caps.maxOpen) revert CapReached(openAfter, caps.maxOpen);
        if (buy) openBuy[token] = openAfter;
        else openSell[token] = openAfter;
    }

    /// @dev Pulls exactly `amount` of `asset` from the caller, refusing tokens that deliver less.
    function _pull(IERC20 asset, uint256 amount) internal {
        uint256 balanceBefore = asset.balanceOf(address(this));
        asset.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = asset.balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert TransferAmountMismatch(received, amount);
    }

    /// @dev Stores what the order was created against: the market's slippage limit, its feed and that
    /// feed's latest round.
    function _anchor(Order storage order, MarketConfig storage market) internal {
        address feed = market.feed;
        (uint80 startRound,,,,) = IAggregatorV3(feed).latestRoundData();
        if (startRound == 0) revert InvalidPrice();
        order.maxSlippageBps = market.maxSlippageBps;
        order.startFeed = feed;
        order.startRound = startRound;
    }

    /// @dev Reverts unless a change is queued, its wait is over and it has not lapsed.
    function _checkReady(uint64 readyAt) internal view {
        if (readyAt == 0) revert NoPendingChange();
        if (block.timestamp < readyAt) revert ChangeNotReady(readyAt);
        uint256 lapsedAt = uint256(readyAt) + CHANGE_GRACE_PERIOD;
        if (block.timestamp > lapsedAt) revert ChangeLapsed(lapsedAt);
    }

    /// @dev Checks a market input and builds the enabled configuration it stands for.
    function _marketConfig(address token, MarketInput memory input) internal view returns (MarketConfig memory) {
        if (token == address(0) || input.feed == address(0) || input.pool == address(0)) revert ZeroAddress();
        if (input.maxStaleness == 0) revert InvalidMarketConfig();
        if (input.maxDeviationBps == 0 || input.maxDeviationBps >= BPS) revert InvalidMarketConfig();
        if (input.maxSlippageBps == 0 || input.maxSlippageBps >= BPS) revert InvalidMarketConfig();

        IUniswapV3PoolMinimal pool = IUniswapV3PoolMinimal(input.pool);
        address token0 = pool.token0();
        address token1 = pool.token1();
        bool tokenIsToken0 = false;
        if (token0 == token && token1 == address(usdg)) {
            tokenIsToken0 = true;
        } else if (token0 != address(usdg) || token1 != token) {
            revert InvalidMarketConfig();
        }

        uint8 feedDecimals = IAggregatorV3(input.feed).decimals();
        uint256 tokenDecimals = IERC20Metadata(token).decimals();
        if (tokenDecimals + feedDecimals < usdgDecimals) revert InvalidMarketConfig();
        uint256 exponent = tokenDecimals + feedDecimals - usdgDecimals;
        if (exponent > 60) revert InvalidMarketConfig();

        if (input.checkOraclePaused) IStockToken(token).oraclePaused();

        return MarketConfig({
            enabled: true,
            checkOraclePaused: input.checkOraclePaused,
            tokenIsToken0: tokenIsToken0,
            feedDecimals: feedDecimals,
            maxStaleness: input.maxStaleness,
            maxDeviationBps: input.maxDeviationBps,
            maxSlippageBps: input.maxSlippageBps,
            feed: input.feed,
            pool: input.pool,
            priceScale: 10 ** exponent
        });
    }

    /// @dev True when one side's limits can be stored: maxOrder at most maxOpen, and on an open side
    /// minOrder at most maxOrder. A closed side (maxOpen zero) refuses every order through maxOrder.
    function _validSideCaps(SideCaps calldata side) internal pure returns (bool) {
        if (side.maxOrder > side.maxOpen) return false;
        return side.maxOpen == 0 || side.minOrder <= side.maxOrder;
    }

    /// @dev Lowers the escrowed total of a side when an order leaves escrow.
    function _release(address token, bool buy, uint256 amount) internal {
        if (buy) openBuy[token] -= amount;
        else openSell[token] -= amount;
    }

    /// @dev Reads the Chainlink price and enforces the freshness gate.
    function _freshPrice(address token, MarketConfig memory market)
        internal
        view
        returns (uint256 price, uint256 updatedAt)
    {
        int256 answer;
        (, answer,, updatedAt,) = IAggregatorV3(market.feed).latestRoundData();
        if (answer <= 0 || updatedAt > block.timestamp) revert InvalidPrice();
        if (block.timestamp - updatedAt > market.maxStaleness) revert StalePrice(updatedAt, market.maxStaleness);
        if (market.checkOraclePaused && IStockToken(token).oraclePaused()) revert OraclePaused();
        // casting to 'uint256' is safe because answer is positive
        // forge-lint: disable-next-line(unsafe-typecast)
        price = uint256(answer);
    }

    /// @dev Reverts unless `kind` belongs to the order's side: buy kinds on buy orders, sell kinds on sell orders.
    function _checkSide(bool buy, uint8 kind) internal pure {
        bool buyKind = kind == KIND_BUY_LIMIT || kind == KIND_BUY_STOP;
        bool sellKind = kind == KIND_STOP_LOSS || kind == KIND_TAKE_PROFIT || kind == KIND_TRAILING_STOP;
        if (buy ? !buyKind : !sellKind) revert InvalidKind(kind);
    }

    /// @dev Reverts unless the trigger condition holds on the Chainlink price. Stop-loss and buy limit fire
    /// at or below the trigger, take-profit and buy stop at or above it.
    function _checkTrigger(OrderParams calldata params, uint256 feedPrice) internal pure {
        if (params.trailBps != 0) revert InvalidTrail(params.triggerPrice, params.trailBps);
        if (params.kind == KIND_STOP_LOSS || params.kind == KIND_BUY_LIMIT) {
            if (feedPrice > params.triggerPrice) revert TriggerNotMet(feedPrice, params.triggerPrice);
        } else if (params.kind == KIND_TAKE_PROFIT || params.kind == KIND_BUY_STOP) {
            if (feedPrice < params.triggerPrice) revert TriggerNotMet(feedPrice, params.triggerPrice);
        } else {
            revert InvalidKind(params.kind);
        }
    }

    /// @dev Price of a feed round that may serve as a trailing stop's peak. A Chainlink proxy round id
    /// carries the phase (one aggregator) in its top 16 bits, and only inside one phase do ids follow
    /// publication order. So on the feed the order was created against, a round of the same phase as
    /// startRound (the latest round at creation) counts when its id is at least startRound, which is exact
    /// even for rounds sharing the creation second. A round of an earlier phase never counts. A round of
    /// a later phase counts only when it was published after the creation second, because a new
    /// aggregator can hold rounds from before it was confirmed, and a rollback gives an old aggregator's
    /// whole history a new, higher phase. On any other feed (the market moved to it after creation) the
    /// same time rule applies. Unknown rounds either revert in the feed or return zeros, and both are
    /// rejected.
    function _peakPrice(address feed, address startFeed, uint80 startRound, uint64 createdAt, uint80 roundId)
        internal
        view
        returns (uint256)
    {
        (, int256 answer,, uint256 updatedAt,) = IAggregatorV3(feed).getRoundData(roundId);
        if (answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp) revert InvalidPeakRound(roundId);
        if (feed == startFeed && roundId >> 64 == startRound >> 64) {
            if (roundId < startRound) revert InvalidPeakRound(roundId);
        } else if ((feed == startFeed && roundId < startRound) || updatedAt <= createdAt) {
            revert InvalidPeakRound(roundId);
        }
        // casting to 'uint256' is safe because answer is positive
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint256(answer);
    }

    /// @dev Reverts unless the params form a valid trailing stop and the price sits trailBps or more below
    /// the peak, inclusive like the stop-loss trigger.
    function _checkTrail(OrderParams calldata params, uint256 feedPrice, uint256 peakPrice) internal pure {
        if (params.triggerPrice != 0 || params.trailBps == 0 || params.trailBps >= BPS) {
            revert InvalidTrail(params.triggerPrice, params.trailBps);
        }
        if (feedPrice * BPS > peakPrice * (BPS - params.trailBps)) {
            revert TrailNotMet(feedPrice, peakPrice, params.trailBps);
        }
    }

    /// @dev Spot price of the pool in feed units per token, assuming USDG trades at one dollar.
    function _poolPrice(MarketConfig memory market) internal view returns (uint256) {
        (uint160 sqrtPriceX96,,,,,,) = IUniswapV3PoolMinimal(market.pool).slot0();
        uint256 priceX128 = Math.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
        if (market.tokenIsToken0) return Math.mulDiv(priceX128, market.priceScale, 1 << 128);
        if (priceX128 == 0) return 0;
        return Math.mulDiv(1 << 128, market.priceScale, priceX128);
    }

    /// @dev Absolute gap between pool and feed price, in basis points of the feed price.
    function _deviationBps(uint256 poolPrice, uint256 feedPrice) internal pure returns (uint256) {
        uint256 gap = poolPrice > feedPrice ? poolPrice - feedPrice : feedPrice - poolPrice;
        return Math.mulDiv(gap, BPS, feedPrice, Math.Rounding.Ceil);
    }

    /// @dev Swaps exactly `amount` of the escrowed asset in the configured pool: `token` into USDG for a
    /// sell, USDG into `token` for a buy. Measures what `recipient` received.
    function _swap(address token, MarketConfig memory market, uint256 amount, address recipient, bool buy)
        internal
        returns (uint256 amountOut)
    {
        IERC20 input = buy ? usdg : IERC20(token);
        IERC20 output = buy ? IERC20(token) : usdg;
        uint256 inputBefore = input.balanceOf(address(this));
        uint256 outputBefore = output.balanceOf(recipient);

        _activePool = market.pool;
        _activeToken = address(input);
        _activeAmount = amount;
        bool zeroForOne = buy ? !market.tokenIsToken0 : market.tokenIsToken0;
        IUniswapV3PoolMinimal(market.pool).swap(
            recipient,
            zeroForOne,
            SafeCast.toInt256(amount),
            zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
            ""
        );
        _activePool = address(0);
        _activeToken = address(0);
        _activeAmount = 0;

        uint256 spent = inputBefore - input.balanceOf(address(this));
        if (spent != amount) revert IncompleteSwap(spent, amount);
        amountOut = output.balanceOf(recipient) - outputBefore;
    }
}
