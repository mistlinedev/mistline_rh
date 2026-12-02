// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IUniswapV3Factory} from "v3-core/interfaces/IUniswapV3Factory.sol";
import {IUniswapV3Pool} from "v3-core/interfaces/IUniswapV3Pool.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {MockAggregator, MockERC20, MockStockToken, ReentrantStockToken} from "./mocks/Mocks.sol";
import {PoolHelper} from "./helpers/PoolHelper.sol";

/// @notice Shared setup: real Uniswap v3 pools, mock Chainlink feeds and mock Stock Tokens.
/// TSLA sits below USDG in address order (token0) and NVDA above it (token1), as on mainnet
/// where both orientations exist.
abstract contract VeilstopEscrowBase is Test {
    address internal constant USDG_ADDR = 0x8000000000000000000000000000000000000008;
    address internal constant TSLA_ADDR = 0x1000000000000000000000000000000000000001;
    address internal constant NVDA_ADDR = 0xF000000000000000000000000000000000000001;
    address internal constant EVIL_ADDR = 0x2000000000000000000000000000000000000002;

    uint256 internal constant TSLA_PRICE = 388e8;
    uint256 internal constant NVDA_PRICE = 165e8;
    uint24 internal constant POOL_FEE = 3000;
    uint128 internal constant LIQUIDITY = 2e16;
    uint32 internal constant MAX_STALENESS = 1 hours;
    uint16 internal constant MAX_DEVIATION_BPS = 150;
    uint16 internal constant MAX_SLIPPAGE_BPS = 500;
    uint16 internal constant SLIPPAGE_BPS = 100;
    uint256 internal constant START_TIME = 1_760_000_000;
    uint256 internal constant CHANGE_DELAY = 2 days;

    address internal admin = makeAddr("admin");
    address internal agent = makeAddr("agent");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    IUniswapV3Factory internal factory;
    PoolHelper internal helper;
    MockERC20 internal usdg;
    MockStockToken internal tsla;
    MockStockToken internal nvda;
    ReentrantStockToken internal evil;
    MockAggregator internal tslaFeed;
    MockAggregator internal nvdaFeed;
    MockAggregator internal evilFeed;
    IUniswapV3Pool internal tslaPool;
    IUniswapV3Pool internal nvdaPool;
    IUniswapV3Pool internal evilPool;
    VeilstopEscrow internal escrow;

    function setUp() public virtual {
        vm.warp(START_TIME);

        factory = IUniswapV3Factory(deployCode("out/UniswapV3Factory.sol/UniswapV3Factory.json"));
        helper = new PoolHelper();

        deployCodeTo("Mocks.sol:MockERC20", abi.encode("Global Dollar", "USDG", uint8(6)), USDG_ADDR);
        deployCodeTo("Mocks.sol:MockStockToken", abi.encode("Tesla", "TSLA"), TSLA_ADDR);
        deployCodeTo("Mocks.sol:MockStockToken", abi.encode("NVIDIA", "NVDA"), NVDA_ADDR);
        deployCodeTo("Mocks.sol:ReentrantStockToken", abi.encode("Evil", "EVIL"), EVIL_ADDR);
        usdg = MockERC20(USDG_ADDR);
        tsla = MockStockToken(TSLA_ADDR);
        nvda = MockStockToken(NVDA_ADDR);
        evil = ReentrantStockToken(EVIL_ADDR);

        tslaFeed = _feed("RHTSLA / USD", TSLA_PRICE);
        nvdaFeed = _feed("RHNVDA / USD", NVDA_PRICE);
        evilFeed = _feed("EVIL / USD", TSLA_PRICE);

        tslaPool = _pool(address(tsla), TSLA_PRICE);
        nvdaPool = _pool(address(nvda), NVDA_PRICE);
        evilPool = _pool(address(evil), TSLA_PRICE);

        escrow = new VeilstopEscrow(admin, address(usdg), agent, CHANGE_DELAY);
        vm.startPrank(admin);
        escrow.setMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        escrow.setMarket(address(nvda), _marketInput(address(nvdaFeed), address(nvdaPool), true));
        escrow.setMarket(address(evil), _marketInput(address(evilFeed), address(evilPool), true));
        _openCaps(address(tsla));
        _openCaps(address(nvda));
        _openCaps(address(evil));
        vm.stopPrank();

        _fund(alice);
        _fund(bob);
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev Caps far above any test amount, so tests that are not about caps behave as before. Call as admin.
    function _openCaps(address token) internal {
        VeilstopEscrow.SideCaps memory wide =
            VeilstopEscrow.SideCaps({maxOrder: type(uint128).max, maxOpen: type(uint128).max, minOrder: 0});
        escrow.setCaps(token, wide, wide);
    }

    /// @dev Changes an existing market through the timelock as admin: queue, wait, apply, then return to
    /// the starting time, so feed freshness and round times in the calling test stay as they were.
    function _reconfigure(address token, VeilstopEscrow.MarketInput memory input) internal {
        uint256 start = block.timestamp;
        vm.startPrank(admin);
        escrow.queueMarket(token, input);
        vm.warp(start + CHANGE_DELAY);
        escrow.applyMarket(token);
        vm.stopPrank();
        vm.warp(start);
    }

    function _feed(string memory description, uint256 price) internal returns (MockAggregator feed) {
        feed = new MockAggregator(8, description);
        feed.set(int256(price), block.timestamp);
    }

    function _pool(address stock, uint256 price) internal returns (IUniswapV3Pool pool) {
        pool = IUniswapV3Pool(factory.createPool(stock, address(usdg), POOL_FEE));
        pool.initialize(_sqrtPriceX96(price, stock < address(usdg)));
        helper.addFullRange(pool, LIQUIDITY);
    }

    /// @dev sqrtPriceX96 for a feed-unit price (8 decimals) of an 18-decimal token against 6-decimal USDG.
    function _sqrtPriceX96(uint256 feedPrice, bool stockIsToken0) internal pure returns (uint160) {
        uint256 priceX192 = stockIsToken0
            ? Math.mulDiv(feedPrice, 1 << 192, 1e20)
            : Math.mulDiv(1e20, 1 << 192, feedPrice);
        return uint160(Math.sqrt(priceX192));
    }

    function _marketInput(address feed, address pool, bool checkPaused)
        internal
        pure
        returns (VeilstopEscrow.MarketInput memory)
    {
        return VeilstopEscrow.MarketInput({
            feed: feed,
            pool: pool,
            maxStaleness: MAX_STALENESS,
            maxDeviationBps: MAX_DEVIATION_BPS,
            maxSlippageBps: MAX_SLIPPAGE_BPS,
            checkOraclePaused: checkPaused
        });
    }

    function _fund(address user) internal {
        tsla.mint(user, 1_000e18);
        nvda.mint(user, 1_000e18);
        evil.mint(user, 1_000e18);
        vm.startPrank(user);
        tsla.approve(address(escrow), type(uint256).max);
        nvda.approve(address(escrow), type(uint256).max);
        evil.approve(address(escrow), type(uint256).max);
        vm.stopPrank();
    }

    function _params(uint8 kind, uint256 trigger, uint16 slippageBps)
        internal
        pure
        returns (VeilstopEscrow.OrderParams memory)
    {
        return VeilstopEscrow.OrderParams({kind: kind, triggerPrice: trigger, slippageBps: slippageBps, trailBps: 0});
    }

    function _expiry() internal view returns (uint64) {
        return uint64(block.timestamp + 30 days);
    }

    /// @dev Creates a single order as `user`. The commitment is computed before the prank.
    function _create(address user, address token, uint256 amount, VeilstopEscrow.OrderParams memory p, bytes32 salt)
        internal
        returns (uint256 orderId)
    {
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(user, token, amount, expiry, p, salt);
        vm.prank(user);
        orderId = escrow.createOrder(token, amount, commitment, expiry);
    }

    function _execute(uint256 orderId, VeilstopEscrow.OrderParams memory p, bytes32 salt)
        internal
        returns (uint256 amountOut)
    {
        vm.prank(agent);
        amountOut = escrow.execute(orderId, p, salt);
    }

    function _status(uint256 orderId) internal view returns (VeilstopEscrow.Status) {
        return escrow.getOrder(orderId).status;
    }

    function _setPrice(MockAggregator feed, uint256 price) internal {
        feed.set(int256(price), block.timestamp);
    }

    function _scale() internal pure returns (uint256) {
        return 1e20;
    }
}
