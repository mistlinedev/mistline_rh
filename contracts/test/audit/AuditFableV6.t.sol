// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../../src/VeilstopEscrow.sol";
import {MockStockToken} from "../mocks/Mocks.sol";
import {VeilstopEscrowBase} from "../VeilstopEscrowBase.t.sol";

/// @notice One Chainlink aggregator, which is one phase of a feed proxy. Rounds count from 1 and an
/// unknown round returns zeros, like the OCR2 aggregator.
contract PhaseAggregator {
    struct Transmission {
        int256 answer;
        uint256 timestamp;
    }

    mapping(uint64 => Transmission) internal _transmissions;
    uint64 public latestRound;

    /// @notice Publishes a new round at the current block time.
    function transmit(int256 answer) external {
        latestRound++;
        _transmissions[latestRound] = Transmission({answer: answer, timestamp: block.timestamp});
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return getRoundData(latestRound);
    }

    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        Transmission memory t = _transmissions[uint64(roundId)];
        return (roundId, t.answer, t.timestamp, t.timestamp, roundId);
    }
}

/// @notice The round id scheme of Chainlink's AggregatorProxy (EACAggregatorProxy): the phase sits in the
/// top 16 bits and the aggregator's own round in the low 64. confirmAggregator starts a new phase on
/// the aggregator it is given. getRoundData routes by the phase bits to that phase's aggregator and
/// returns whatever round that aggregator holds, including rounds it published before it was confirmed.
contract PhasedProxy {
    uint16 public phaseId;
    mapping(uint16 => PhaseAggregator) public phaseAggregators;

    function decimals() external pure returns (uint8) {
        return 8;
    }

    /// @notice Points the proxy at `aggregator` as a new phase, like AggregatorProxy.confirmAggregator.
    function confirmAggregator(PhaseAggregator aggregator) external {
        phaseId++;
        phaseAggregators[phaseId] = aggregator;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        uint16 phase = phaseId;
        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredIn) =
            phaseAggregators[phase].latestRoundData();
        return (_withPhase(phase, id), answer, startedAt, updatedAt, _withPhase(phase, answeredIn));
    }

    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        uint16 phase = uint16(roundId >> 64);
        PhaseAggregator aggregator = phaseAggregators[phase];
        require(address(aggregator) != address(0), "No data present");
        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredIn) =
            aggregator.getRoundData(uint64(roundId));
        return (_withPhase(phase, id), answer, startedAt, updatedAt, _withPhase(phase, answeredIn));
    }

    function _withPhase(uint16 phase, uint80 id) internal pure returns (uint80) {
        return uint80((uint256(phase) << 64) | id);
    }
}

interface ISwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

/// @notice A pool the escrow owner could pair with a new token through setMarket, which needs no wait.
/// It quotes any price it likes, pays the buyer in its own token and asks the escrow for the order's
/// USDG `pulls` times, or for `extra` more than the order holds.
contract HostilePool {
    address public immutable token0;
    address public immutable token1;
    uint160 internal immutable _sqrtPriceX96;
    uint256 public pulls = 1;
    uint256 public extra;

    constructor(address usdg_, address stock_, uint160 sqrtPriceX96_) {
        token0 = usdg_;
        token1 = stock_;
        _sqrtPriceX96 = sqrtPriceX96_;
    }

    function set(uint256 pulls_, uint256 extra_) external {
        pulls = pulls_;
        extra = extra_;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (_sqrtPriceX96, 0, 0, 0, 0, 0, true);
    }

    function swap(address recipient, bool, int256 amountSpecified, uint160, bytes calldata)
        external
        returns (int256, int256)
    {
        // Pay the buyer far more of the worthless token than any minimum output asks for.
        MockStockToken(token1).mint(recipient, 1_000_000e18);
        for (uint256 i; i < pulls; ++i) {
            ISwapCallback(msg.sender).uniswapV3SwapCallback(amountSpecified + int256(extra), 0, "");
        }
        return (amountSpecified, 0);
    }
}

/// @notice Regression tests and supporting checks for the review of 2026-12-02,
/// escrow v6, fixed in v7: the peak rule per Chainlink phase (V6-01) and enableMarket (V6-04).
/// The multi-market tests found nothing and stay as checks.
contract AuditFableV6Test is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    uint8 internal constant TS = 2;
    uint8 internal constant BUY_STOP = 4;
    uint16 internal constant TRAIL_BPS = 500;
    bytes32 internal constant SALT = keccak256("audit-v6");

    address internal mallory = makeAddr("mallory");

    function _trail(uint16 trailBps) internal pure returns (VeilstopEscrow.OrderParams memory) {
        return VeilstopEscrow.OrderParams({kind: TS, triggerPrice: 0, slippageBps: SLIPPAGE_BPS, trailBps: trailBps});
    }

    function _fundUsdg(address user, uint256 amount) internal {
        usdg.mint(user, amount);
        vm.prank(user);
        usdg.approve(address(escrow), type(uint256).max);
    }

    // ---------------------------------------------------------------------------------------------
    // V6-01: on the start feed a round of a later Chainlink phase counts as a peak even when it was
    // published before the order was created
    // ---------------------------------------------------------------------------------------------

    /// @notice The usual Chainlink upgrade. The next aggregator is deployed and reports for a while
    /// before the proxy is pointed at it, so its first rounds are older than the switch. Their proxy ids
    /// carry the new phase, which makes them larger than every id of the old phase, so the escrow takes
    /// them for "rounds since creation" of every order created in the old phase.
    /// Alice places a 5 percent trailing stop at 388. The price then slips to 380, which is 2.1 percent.
    /// A true trailing stop does not fire. After the phase change the agent names the new aggregator's
    /// round 1, a 500 print from the day before Alice's order existed, and the escrow sells her token.
    function test_AuditFix_V6_01_ARoundOfALaterPhaseCountsOnlyWhenPublishedAfterTheOrder() public {
        PhaseAggregator live = new PhaseAggregator();
        PhaseAggregator next = new PhaseAggregator();
        PhasedProxy proxy = new PhasedProxy();
        proxy.confirmAggregator(live); // phase 1

        // Day 0: TSLA trades at 500. Both aggregators report it, only `live` is behind the proxy.
        live.transmit(500e8);
        next.transmit(500e8);
        // Day 1: TSLA trades at 388.
        vm.warp(block.timestamp + 1 days);
        live.transmit(int256(TSLA_PRICE));
        next.transmit(int256(TSLA_PRICE));
        _reconfigure(address(tsla), _marketInput(address(proxy), address(tslaPool), true));

        // Alice places her trailing stop an hour later. The latest round is phase 1 round 2, at 388.
        vm.warp(block.timestamp + 1 hours);
        VeilstopEscrow.OrderParams memory p = _trail(TRAIL_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        VeilstopEscrow.Order memory order = escrow.getOrder(id);
        uint80 startRound = (uint80(1) << 64) + 2;
        assertEq(order.startFeed, address(proxy), "anchored on the proxy");
        assertEq(order.startRound, startRound, "anchored on the latest round at creation");

        // An hour later the price is 380 on both aggregators, and Chainlink confirms the next one.
        vm.warp(block.timestamp + 1 hours);
        helper.moveTo(tslaPool, _sqrtPriceX96(380e8, true));
        live.transmit(380e8);
        next.transmit(380e8);
        proxy.confirmAggregator(next); // phase 2
        (uint80 latest, int256 answer,,,) = proxy.latestRoundData();
        assertEq(latest, (uint80(2) << 64) + 3, "phase 2, the aggregator's third round");
        assertEq(answer, 380e8);

        // Every price since Alice's order: 388 at creation and 380 now. The trail is not met on either.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, 380e8, TSLA_PRICE, TRAIL_BPS));
        escrow.executeTrailing(id, p, SALT, startRound);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, 380e8, 380e8, TRAIL_BPS));
        escrow.executeTrailing(id, p, SALT, latest);
        // Inside the old phase the id rule is right: the 500 print of phase 1 is refused.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, startRound - 1));
        escrow.executeTrailing(id, p, SALT, startRound - 1);

        // The same 500 print read through phase 2 is refused: its id is above the start round, but it
        // was published a day before the order, and in a later phase only the time counts.
        uint80 early = (uint80(2) << 64) + 1;
        (, int256 earlyAnswer,, uint256 earlyAt,) = proxy.getRoundData(early);
        assertEq(earlyAnswer, 500e8);
        assertLt(earlyAt, order.createdAt, "published before the order was created");
        assertGt(early, startRound, "yet its id is above the order's start round");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, early));
        escrow.executeTrailing(id, p, SALT, early);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open), "still open");

        // A round of phase 2 published after the order is a real peak: 420, then a fall to 395, which
        // is 5.95 percent below it, sells.
        vm.warp(block.timestamp + 1 hours);
        next.transmit(420e8);
        uint80 peak = (uint80(2) << 64) + 4;
        vm.warp(block.timestamp + 1 hours);
        next.transmit(395e8);
        helper.moveTo(tslaPool, _sqrtPriceX96(395e8, true));
        uint256 usdgBefore = usdg.balanceOf(alice);
        vm.prank(agent);
        uint256 out = escrow.executeTrailing(id, p, SALT, peak);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed), "sold on a peak since creation");
        assertEq(usdg.balanceOf(alice) - usdgBefore, out);
        assertEq(tsla.balanceOf(address(escrow)), 0);
    }

    /// @notice The same hole without a parallel aggregator. Chainlink rolls a feed back to an earlier
    /// aggregator by confirming it again, which gives it a new, higher phase id. Every round that
    /// aggregator ever published is then readable under the new phase, so its whole history counts as
    /// "since creation" for every order created before the rollback.
    function test_AuditFix_V6_01_ARollbackDoesNotReopenAnOldAggregatorsHistory() public {
        PhaseAggregator first = new PhaseAggregator();
        PhaseAggregator second = new PhaseAggregator();
        PhasedProxy proxy = new PhasedProxy();
        proxy.confirmAggregator(first); // phase 1
        first.transmit(500e8); // day 0: TSLA at 500

        vm.warp(block.timestamp + 1 days);
        proxy.confirmAggregator(second); // phase 2, a clean start: its first round comes after the switch
        second.transmit(int256(TSLA_PRICE));
        _reconfigure(address(tsla), _marketInput(address(proxy), address(tslaPool), true));

        vm.warp(block.timestamp + 1 hours);
        VeilstopEscrow.OrderParams memory p = _trail(TRAIL_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        VeilstopEscrow.Order memory order = escrow.getOrder(id);
        assertEq(order.startRound, (uint80(2) << 64) + 1);

        vm.warp(block.timestamp + 1 hours);
        helper.moveTo(tslaPool, _sqrtPriceX96(380e8, true));
        second.transmit(380e8);
        // The upgrade is rolled back: the first aggregator becomes phase 3 and reports again.
        proxy.confirmAggregator(first);
        first.transmit(380e8);

        uint80 old = (uint80(3) << 64) + 1;
        (, int256 oldAnswer,, uint256 oldAt,) = proxy.getRoundData(old);
        assertEq(oldAnswer, 500e8);
        assertLt(oldAt, order.createdAt, "published before the order was created");

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, old));
        escrow.executeTrailing(id, p, SALT, old);
        // Phase 1 is earlier than the order's phase and never counts, even by id, and even for a round
        // it published after the order: the rolled-back aggregator's new round is readable as phase 1
        // round 2 as well, with a time after the creation second.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, (uint80(1) << 64) + 1));
        escrow.executeTrailing(id, p, SALT, (uint80(1) << 64) + 1);
        (,,, uint256 lateAt,) = proxy.getRoundData((uint80(1) << 64) + 2);
        assertGt(lateAt, order.createdAt, "published after the order");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, (uint80(1) << 64) + 2));
        escrow.executeTrailing(id, p, SALT, (uint80(1) << 64) + 2);
        // The rolled-back aggregator's new round, published after the order, still counts as a peak.
        uint80 fresh = (uint80(3) << 64) + 2;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, 380e8, 380e8, TRAIL_BPS));
        escrow.executeTrailing(id, p, SALT, fresh);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open), "a price from before the order sells nothing");
    }

    // ---------------------------------------------------------------------------------------------
    // V6-04: disableMarket cannot be undone for changeDelay, unless a change was queued ahead
    // ---------------------------------------------------------------------------------------------

    /// @notice The owner switches one market off for a false alarm and turns it back on at once with
    /// enableMarket, on the configuration it already had. A stop that crosses after that fills. A queued
    /// change still waits its delay, enableMarket does not apply it.
    function test_AuditFix_V6_04_EnableMarketUndoesADisableWithNoWait() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 380e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        VeilstopEscrow.MarketConfig memory before = escrow.getMarket(address(tsla));
        VeilstopEscrow.MarketInput memory other = _marketInput(address(nvdaFeed), address(tslaPool), true);

        vm.startPrank(admin);
        escrow.queueMarket(address(tsla), other);
        escrow.disableMarket(address(tsla));
        vm.expectEmit(address(escrow));
        emit VeilstopEscrow.MarketEnabled(address(tsla));
        escrow.enableMarket(address(tsla));
        vm.stopPrank();

        VeilstopEscrow.MarketConfig memory afterEnable = escrow.getMarket(address(tsla));
        assertTrue(afterEnable.enabled);
        assertEq(afterEnable.feed, before.feed, "the stored feed, not the queued one");
        assertEq(afterEnable.pool, before.pool);
        assertEq(escrow.getPendingMarket(address(tsla)).input.feed, address(nvdaFeed), "the queued change is still queued");
        uint64 readyAt = escrow.getPendingMarket(address(tsla)).readyAt;
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeNotReady.selector, readyAt));
        escrow.applyMarket(address(tsla));

        helper.moveTo(tslaPool, _sqrtPriceX96(370e8, true));
        _setPrice(tslaFeed, 370e8);
        vm.prank(agent);
        escrow.execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
    }

    /// @notice enableMarket refuses a market that is enabled or does not exist, and anyone but the owner.
    function test_AuditFix_V6_04_EnableMarketRefusals() public {
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketAlreadyEnabled.selector, address(tsla)));
        escrow.enableMarket(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, mallory));
        escrow.enableMarket(mallory);
        escrow.disableMarket(address(tsla));
        vm.stopPrank();
        vm.prank(mallory);
        vm.expectRevert();
        escrow.enableMarket(address(tsla));
        assertFalse(escrow.getMarket(address(tsla)).enabled);
    }

    // ---------------------------------------------------------------------------------------------
    // Multi-market checks with no finding
    // ---------------------------------------------------------------------------------------------

    /// @notice A market added at once through setMarket with a hostile pool cannot reach the USDG that
    /// buy orders of another market escrowed, even when the agent executes an order on it.
    function test_Audit_V6_MultiMarket_HostileMarketCannotTakeAnotherMarketsUsdg() public {
        // Alice's buy order on TSLA: 1,000 USDG sit in the escrow.
        _fundUsdg(alice, 1_000e6);
        VeilstopEscrow.OrderParams memory aliceBuy = _params(BUY_STOP, 500e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(alice, address(tsla), 1_000e6, expiry, aliceBuy, SALT);
        vm.prank(alice);
        escrow.createBuyOrder(address(tsla), 1_000e6, commitment, expiry);

        // The owner adds a market for a token of its own, with a pool of its own. No wait applies.
        MockStockToken junk = new MockStockToken("Junk", "JUNK");
        HostilePool pool = new HostilePool(address(usdg), address(junk), _sqrtPriceX96(TSLA_PRICE, false));
        vm.startPrank(admin);
        escrow.setMarket(address(junk), _marketInput(address(tslaFeed), address(pool), true));
        _openCaps(address(junk));
        vm.stopPrank();

        // Mallory escrows 10 USDG behind a buy on the junk market.
        _fundUsdg(mallory, 10e6);
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, 1, SLIPPAGE_BPS);
        commitment = escrow.computeCommitment(mallory, address(junk), 10e6, expiry, p, SALT);
        vm.prank(mallory);
        uint256 id = escrow.createBuyOrder(address(junk), 10e6, commitment, expiry);
        assertEq(usdg.balanceOf(address(escrow)), 1_010e6);

        // The pool asks for the order's USDG twice.
        pool.set(2, 0);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.IncompleteSwap.selector, 20e6, 10e6));
        escrow.execute(id, p, SALT);
        // The pool asks for one unit more than the order holds.
        pool.set(1, 1);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.UnexpectedCallback.selector);
        escrow.execute(id, p, SALT);
        assertEq(usdg.balanceOf(address(escrow)), 1_010e6, "nothing left the escrow");

        // Asking for exactly the order's amount works, and Alice's 1,000 USDG stay where they are.
        pool.set(1, 0);
        vm.prank(agent);
        escrow.execute(id, p, SALT);
        assertEq(usdg.balanceOf(address(escrow)), 1_000e6);
        assertEq(escrow.openBuy(address(tsla)), 1_000e6);
        assertEq(escrow.openBuy(address(junk)), 0);
    }

    struct Tracked {
        uint256 id;
        address token;
        bool buy;
        uint256 amount;
    }

    Tracked[] internal _tracked;

    /// @notice Random creates, cancels and fills on two markets and both sides. After every step each
    /// market's open totals equal the sum of its open orders, each Stock Token balance equals that
    /// market's openSell, and the one shared USDG balance equals the sum of openBuy over the markets.
    function testFuzz_Audit_V6_MultiMarket_OpenTotalsMatchBalances(uint256 seed) public {
        _fundUsdg(alice, 1_000_000e6);
        _fundUsdg(bob, 1_000_000e6);
        for (uint256 step; step < 24; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            if (r % 4 < 2) _fuzzCreate(r, r % 4 == 1);
            else if (_tracked.length > 0) _fuzzClose(r, r % 4 == 2);
            _checkTotals();
        }
        assertGt(_tracked.length, 0);
    }

    mapping(uint256 => bytes32) internal _salts;
    uint256 internal _fills;

    /// @dev Legs any price meets, at the market's slippage limit, so a fill only depends on the pool.
    function _fuzzLeg(bool buy) internal pure returns (VeilstopEscrow.OrderParams memory) {
        return _params(buy ? BUY_STOP : TP, 1, MAX_SLIPPAGE_BPS);
    }

    function _fuzzCreate(uint256 r, bool buy) internal {
        address user = (r >> 8) % 2 == 0 ? alice : bob;
        address token = (r >> 16) % 2 == 0 ? address(tsla) : address(nvda);
        uint256 amount = buy ? 5e6 + ((r >> 24) % 300e6) : 1e16 + ((r >> 24) % 1e18);
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(user, token, amount, expiry, _fuzzLeg(buy), bytes32(r));
        vm.prank(user);
        uint256 id = buy ? escrow.createBuyOrder(token, amount, c, expiry) : escrow.createOrder(token, amount, c, expiry);
        _tracked.push(Tracked({id: id, token: token, buy: buy, amount: amount}));
        _salts[id] = bytes32(r);
    }

    function _fuzzClose(uint256 r, bool cancel) internal {
        Tracked memory t = _tracked[(r >> 24) % _tracked.length];
        VeilstopEscrow.Order memory o = escrow.getOrder(t.id);
        if (o.status != VeilstopEscrow.Status.Open) return;
        if (cancel) {
            vm.prank(o.owner);
            escrow.cancelOrder(t.id);
            return;
        }
        // Bring the pool back to the feed first, so the fill passes the band.
        if (t.token == address(tsla)) helper.moveTo(tslaPool, _sqrtPriceX96(TSLA_PRICE, true));
        else helper.moveTo(nvdaPool, _sqrtPriceX96(NVDA_PRICE, false));
        vm.prank(agent);
        escrow.execute(t.id, _fuzzLeg(t.buy), _salts[t.id]);
        _fills++;
    }

    function _checkTotals() internal view {
        uint256 tslaSell;
        uint256 nvdaSell;
        uint256 tslaBuy;
        uint256 nvdaBuy;
        for (uint256 i; i < _tracked.length; ++i) {
            Tracked memory t = _tracked[i];
            if (escrow.getOrder(t.id).status != VeilstopEscrow.Status.Open) continue;
            if (t.token == address(tsla)) {
                if (t.buy) tslaBuy += t.amount;
                else tslaSell += t.amount;
            } else {
                if (t.buy) nvdaBuy += t.amount;
                else nvdaSell += t.amount;
            }
        }
        assertEq(escrow.openSell(address(tsla)), tslaSell, "TSLA openSell");
        assertEq(escrow.openSell(address(nvda)), nvdaSell, "NVDA openSell");
        assertEq(escrow.openBuy(address(tsla)), tslaBuy, "TSLA openBuy");
        assertEq(escrow.openBuy(address(nvda)), nvdaBuy, "NVDA openBuy");
        assertEq(tsla.balanceOf(address(escrow)), tslaSell, "TSLA held");
        assertEq(nvda.balanceOf(address(escrow)), nvdaSell, "NVDA held");
        assertEq(usdg.balanceOf(address(escrow)), tslaBuy + nvdaBuy, "USDG held is the sum over markets");
    }
}
