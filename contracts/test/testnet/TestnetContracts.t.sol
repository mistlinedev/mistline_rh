// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IUniswapV3Factory} from "v3-core/interfaces/IUniswapV3Factory.sol";
import {IUniswapV3Pool} from "v3-core/interfaces/IUniswapV3Pool.sol";

import {VeilstopEscrow} from "../../src/VeilstopEscrow.sol";
import {TestnetUSDG} from "../../src/testnet/TestnetUSDG.sol";
import {TestnetPriceFeed} from "../../src/testnet/TestnetPriceFeed.sol";
import {TestnetPoolOperator, IUniswapV3PoolOperable} from "../../src/testnet/TestnetPoolOperator.sol";
import {MockStockToken} from "../mocks/Mocks.sol";

/// @notice Tests for the testnet stand-ins and the pool layout the testnet deploy script builds:
/// deep USDG-only liquidity below the start price and thin stock-only liquidity above it.
contract TestnetContractsTest is Test {
    uint256 internal constant PRICE = 390e8;
    uint24 internal constant FEE = 3000;
    int24 internal constant SPACING = 60;
    int24 internal constant RANGE = 2220;

    address internal deployer = makeAddr("deployer");
    address internal updater = makeAddr("updater");
    address internal agent = makeAddr("agent");
    address internal trader = makeAddr("trader");
    address internal stranger = makeAddr("stranger");

    IUniswapV3Factory internal factory;
    TestnetUSDG internal usdg;
    TestnetPriceFeed internal feed;
    TestnetPoolOperator internal operator;
    MockStockToken internal tsla;
    IUniswapV3Pool internal pool;
    bool internal stockIsToken0;

    function setUp() public {
        vm.warp(1_760_000_000);
        factory = IUniswapV3Factory(deployCode("out/UniswapV3Factory.sol/UniswapV3Factory.json"));
        tsla = new MockStockToken("Tesla", "TSLA");
        tsla.setPauseSupported(false);

        vm.startPrank(deployer);
        usdg = new TestnetUSDG(deployer);
        feed = new TestnetPriceFeed(deployer, updater, "TSLA / USD (testnet mirror)");
        feed.setAnswer(int256(PRICE));
        operator = new TestnetPoolOperator(deployer);
        vm.stopPrank();

        pool = IUniswapV3Pool(factory.createPool(address(tsla), address(usdg), FEE));
        stockIsToken0 = pool.token0() == address(tsla);
        pool.initialize(_sqrtPriceX96(PRICE));

        tsla.mint(deployer, 10e18);
        vm.startPrank(deployer);
        usdg.mint(deployer, 10_000_000e6);
        usdg.approve(address(operator), type(uint256).max);
        tsla.approve(address(operator), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // TestnetUSDG
    // ---------------------------------------------------------------------------------------------

    function test_usdg_hasSixDecimalsAndOwnerMint() public {
        assertEq(usdg.decimals(), 6);
        vm.prank(deployer);
        usdg.mint(trader, 5e6);
        assertEq(usdg.balanceOf(trader), 5e6);
    }

    function test_usdg_mintRevertsForNonOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        usdg.mint(stranger, 1);
    }

    // ---------------------------------------------------------------------------------------------
    // TestnetPriceFeed
    // ---------------------------------------------------------------------------------------------

    function test_feed_updaterPushStampsBlockTime() public {
        vm.warp(block.timestamp + 100);
        vm.prank(updater);
        feed.setAnswer(380e8);
        (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            feed.latestRoundData();
        assertEq(roundId, 2);
        assertEq(answer, 380e8);
        assertEq(startedAt, block.timestamp);
        assertEq(updatedAt, block.timestamp);
        assertEq(answeredInRound, 2);
        assertEq(feed.decimals(), 8);
    }

    function test_feed_ownerCanPush() public {
        vm.prank(deployer);
        feed.setAnswer(1);
        (, int256 answer,,,) = feed.latestRoundData();
        assertEq(answer, 1);
    }

    function test_feed_strangerCannotPush() public {
        vm.expectRevert(TestnetPriceFeed.NotUpdater.selector);
        vm.prank(stranger);
        feed.setAnswer(1e8);
    }

    function test_feed_rejectsNonPositive() public {
        vm.startPrank(updater);
        vm.expectRevert(TestnetPriceFeed.InvalidAnswer.selector);
        feed.setAnswer(0);
        vm.expectRevert(TestnetPriceFeed.InvalidAnswer.selector);
        feed.setAnswer(-1);
        vm.stopPrank();
    }

    function test_feed_setUpdaterOnlyOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        feed.setUpdater(stranger);

        vm.prank(deployer);
        feed.setUpdater(address(0));
        vm.expectRevert(TestnetPriceFeed.NotUpdater.selector);
        vm.prank(updater);
        feed.setAnswer(1e8);
    }

    // ---------------------------------------------------------------------------------------------
    // TestnetPoolOperator
    // ---------------------------------------------------------------------------------------------

    function test_operator_usdgOnlyRangePaysOnlyUsdg() public {
        (int24 lower, int24 upper) = _usdgRange();
        uint256 tslaBefore = tsla.balanceOf(deployer);
        vm.prank(deployer);
        (uint256 amount0, uint256 amount1) =
            operator.addLiquidity(_op(), lower, upper, 1e15, type(uint256).max, type(uint256).max);
        uint256 stockPaid = stockIsToken0 ? amount0 : amount1;
        uint256 usdgPaid = stockIsToken0 ? amount1 : amount0;
        assertEq(stockPaid, 0);
        assertGt(usdgPaid, 0);
        assertEq(tsla.balanceOf(deployer), tslaBefore);
        assertEq(usdg.balanceOf(address(pool)), usdgPaid);
    }

    function test_operator_addLiquidityRevertsOverCap() public {
        (int24 lower, int24 upper) = _usdgRange();
        vm.prank(deployer);
        vm.expectRevert();
        operator.addLiquidity(_op(), lower, upper, 1e15, 0, 0);
    }

    function test_operator_onlyOwner() public {
        (int24 lower, int24 upper) = _usdgRange();
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        operator.addLiquidity(_op(), lower, upper, 1e15, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        operator.moveTo(_op(), 1, 1);
        vm.stopPrank();
    }

    function test_operator_callbacksRejectOutsiders() public {
        vm.expectRevert(TestnetPoolOperator.UnexpectedCallback.selector);
        operator.uniswapV3MintCallback(1, 1, "");
        vm.expectRevert(TestnetPoolOperator.UnexpectedCallback.selector);
        vm.prank(address(pool));
        operator.uniswapV3SwapCallback(1, 0, "");
    }

    function test_operator_moveToMovesPriceBothWays() public {
        _seed();
        uint256 up = PRICE * 102 / 100;
        vm.prank(deployer);
        operator.moveTo(_op(), _sqrtPriceX96(up), 1_000_000e6);
        assertApproxEqRel(_poolPrice(), up, 1e14);

        vm.prank(deployer);
        operator.moveTo(_op(), _sqrtPriceX96(PRICE), 10e18);
        assertApproxEqRel(_poolPrice(), PRICE, 1e14);
    }

    function test_operator_moveToSameOrZeroIsNoop() public {
        _seed();
        (uint160 before,,,,,,) = pool.slot0();
        vm.startPrank(deployer);
        (int256 a0, int256 a1) = operator.moveTo(_op(), before, 1e18);
        assertEq(a0, 0);
        assertEq(a1, 0);
        operator.moveTo(_op(), _sqrtPriceX96(PRICE / 2), 0);
        vm.stopPrank();
        (uint160 after_,,,,,,) = pool.slot0();
        assertEq(after_, before);
    }

    // ---------------------------------------------------------------------------------------------
    // Escrow on the testnet layout
    // ---------------------------------------------------------------------------------------------

    function test_escrow_stopLossFillsOnTestnetLayout() public {
        _seed();
        VeilstopEscrow escrow = _escrow();
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: 0, triggerPrice: PRICE * 98 / 100, slippageBps: 100, trailBps: 0});
        uint256 orderId = _createOrder(escrow, 0.5e18, p, bytes32(uint256(7)));

        vm.prank(agent);
        vm.expectRevert();
        escrow.execute(orderId, p, bytes32(uint256(7)));

        vm.prank(updater);
        feed.setAnswer(int256(PRICE * 97 / 100));
        vm.prank(agent);
        uint256 out = escrow.execute(orderId, p, bytes32(uint256(7)));
        assertEq(usdg.balanceOf(trader), out);
        assertGe(out, escrow.minOutFor(0.5e18, PRICE * 97 / 100, 100, 1e20));
    }

    function test_escrow_takeProfitFillsAfterPoolMovesUp() public {
        _seed();
        VeilstopEscrow escrow = _escrow();
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: 1, triggerPrice: PRICE * 102 / 100, slippageBps: 200, trailBps: 0});
        // The stock side of the testnet pool is thin (about one faucet TSLA), so take-profit
        // orders stay small. Larger ones fail the minimum output, which is the intended guard.
        uint256 orderId = _createOrder(escrow, 0.1e18, p, bytes32(uint256(8)));

        uint256 up = PRICE * 103 / 100;
        vm.prank(updater);
        feed.setAnswer(int256(up));
        vm.prank(deployer);
        operator.moveTo(_op(), _sqrtPriceX96(up), 1_000_000e6);

        vm.prank(agent);
        uint256 out = escrow.execute(orderId, p, bytes32(uint256(8)));
        assertGe(out, escrow.minOutFor(0.1e18, up, 200, 1e20));
    }

    function test_escrow_largeTakeProfitFailsMinOutOnThinSide() public {
        _seed();
        VeilstopEscrow escrow = _escrow();
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: 1, triggerPrice: PRICE * 102 / 100, slippageBps: 100, trailBps: 0});
        uint256 orderId = _createOrder(escrow, 0.5e18, p, bytes32(uint256(9)));
        uint256 up = PRICE * 103 / 100;
        vm.prank(updater);
        feed.setAnswer(int256(up));
        vm.prank(deployer);
        operator.moveTo(_op(), _sqrtPriceX96(up), 1_000_000e6);

        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.SlippageExceeded.selector);
        escrow.execute(orderId, p, bytes32(uint256(9)));
        assertEq(uint8(escrow.getOrder(orderId).status), uint8(VeilstopEscrow.Status.Open));
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _op() internal view returns (IUniswapV3PoolOperable) {
        return IUniswapV3PoolOperable(address(pool));
    }

    /// @dev Deep USDG-only liquidity on the cheaper side of the price and thin stock-only liquidity
    /// on the dearer side, the layout the deploy script builds.
    function _seed() internal {
        (int24 uLower, int24 uUpper) = _usdgRange();
        (int24 sLower, int24 sUpper) = _stockRange();
        vm.startPrank(deployer);
        operator.addLiquidity(_op(), uLower, uUpper, 1e17, type(uint256).max, type(uint256).max);
        operator.addLiquidity(_op(), sLower, sUpper, 2e14, type(uint256).max, type(uint256).max);
        vm.stopPrank();
    }

    function _escrow() internal returns (VeilstopEscrow escrow) {
        escrow = new VeilstopEscrow(deployer, address(usdg), agent, 10 minutes);
        vm.prank(deployer);
        escrow.setMarket(
            address(tsla),
            VeilstopEscrow.MarketInput({
                feed: address(feed),
                pool: address(pool),
                maxStaleness: 3 hours,
                maxDeviationBps: 500,
                maxSlippageBps: 500,
                checkOraclePaused: false
            })
        );
        VeilstopEscrow.SideCaps memory wide =
            VeilstopEscrow.SideCaps({maxOrder: type(uint128).max, maxOpen: type(uint128).max, minOrder: 0});
        vm.prank(deployer);
        escrow.setCaps(address(tsla), wide, wide);
    }

    function _createOrder(VeilstopEscrow escrow, uint256 amount, VeilstopEscrow.OrderParams memory p, bytes32 salt)
        internal
        returns (uint256)
    {
        tsla.mint(trader, amount);
        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 commitment = escrow.computeCommitment(trader, address(tsla), amount, expiry, p, salt);
        vm.startPrank(trader);
        tsla.approve(address(escrow), amount);
        uint256 orderId = escrow.createOrder(address(tsla), amount, commitment, expiry);
        vm.stopPrank();
        return orderId;
    }

    function _floorTick() internal view returns (int24) {
        (, int24 tick,,,,,) = pool.slot0();
        int24 floor = (tick / SPACING) * SPACING;
        if (tick < 0 && tick % SPACING != 0) floor -= SPACING;
        return floor;
    }

    /// @dev Range a falling stock price runs into. Holds only USDG.
    function _usdgRange() internal view returns (int24 lower, int24 upper) {
        int24 floor = _floorTick();
        // With the stock as token0 a lower stock price is a lower tick, otherwise a higher one.
        return stockIsToken0 ? (floor - RANGE, floor) : (floor + SPACING, floor + SPACING + RANGE);
    }

    /// @dev Range a rising stock price runs into. Holds only the stock.
    function _stockRange() internal view returns (int24 lower, int24 upper) {
        int24 floor = _floorTick();
        return stockIsToken0 ? (floor + SPACING, floor + SPACING + RANGE) : (floor - RANGE, floor);
    }

    function _sqrtPriceX96(uint256 feedPrice) internal view returns (uint160) {
        uint256 priceX192 =
            stockIsToken0 ? Math.mulDiv(feedPrice, 1 << 192, 1e20) : Math.mulDiv(1e20, 1 << 192, feedPrice);
        return uint160(Math.sqrt(priceX192));
    }

    function _poolPrice() internal view returns (uint256) {
        (uint160 sqrtPriceX96,,,,,,) = pool.slot0();
        uint256 priceX128 = Math.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
        if (stockIsToken0) return Math.mulDiv(priceX128, 1e20, 1 << 128);
        return Math.mulDiv(1 << 128, 1e20, priceX128);
    }
}
