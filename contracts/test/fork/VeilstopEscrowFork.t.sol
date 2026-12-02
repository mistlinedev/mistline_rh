// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {VeilstopEscrow} from "../../src/VeilstopEscrow.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";
import {IStockToken} from "../../src/interfaces/IStockToken.sol";

/// @notice Runs the escrow against the real TSLA Stock Token, its Chainlink feed and its Uniswap v3
/// USDG pool on Robinhood Chain mainnet. Skipped unless ROBINHOOD_MAINNET_RPC is set.
/// Optional ROBINHOOD_FORK_BLOCK pins the block, otherwise the latest block is used.
contract VeilstopEscrowForkTest is Test {
    address internal constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address internal constant TSLA_FEED = 0x4A1166a659A55625345e9515b32adECea5547C38;
    address internal constant TSLA_POOL = 0xf4ACdAEEB7022862A763C9B1B885e11191c889E3;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    uint256 internal constant CHAIN_ID = 4663;

    address internal admin = makeAddr("admin");
    address internal agent = makeAddr("agent");
    address internal alice = makeAddr("alice");

    VeilstopEscrow internal escrow;
    bool internal forked;

    function setUp() public {
        string memory rpc = vm.envOr("ROBINHOOD_MAINNET_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 pinned = vm.envOr("ROBINHOOD_FORK_BLOCK", uint256(0));
        if (pinned == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, pinned);
        forked = true;
        assertEq(block.chainid, CHAIN_ID, "not Robinhood Chain mainnet");

        escrow = new VeilstopEscrow(admin, USDG, agent, 2 days);
        vm.prank(admin);
        // Staleness is wide here so the swap path can be tested at any hour. The real gate is
        // checked separately in test_Fork_StalenessGateMatchesFeedAge.
        escrow.setMarket(TSLA, _input(7 days));
        VeilstopEscrow.SideCaps memory wide =
            VeilstopEscrow.SideCaps({maxOrder: type(uint128).max, maxOpen: type(uint128).max, minOrder: 0});
        vm.prank(admin);
        escrow.setCaps(TSLA, wide, wide);
    }

    modifier onlyFork() {
        if (!forked) vm.skip(true);
        _;
    }

    function _input(uint32 maxStaleness) internal pure returns (VeilstopEscrow.MarketInput memory) {
        return VeilstopEscrow.MarketInput({
            feed: TSLA_FEED,
            pool: TSLA_POOL,
            maxStaleness: maxStaleness,
            maxDeviationBps: 150,
            maxSlippageBps: 500,
            checkOraclePaused: true
        });
    }

    function _feed() internal view returns (uint256 price, uint256 updatedAt) {
        int256 answer;
        (, answer,, updatedAt,) = IAggregatorV3(TSLA_FEED).latestRoundData();
        // forge-lint: disable-next-line(unsafe-typecast)
        price = uint256(answer);
    }

    function test_Fork_MarketConfigMatchesChain() public onlyFork {
        VeilstopEscrow.MarketConfig memory m = escrow.getMarket(TSLA);
        assertTrue(m.tokenIsToken0, "TSLA should be token0 in its USDG pool");
        assertEq(m.feedDecimals, 8);
        assertEq(m.priceScale, 1e20);
        assertEq(escrow.usdgDecimals(), 6);
        assertFalse(IStockToken(TSLA).oraclePaused(), "TSLA oracle paused at fork block");

        VeilstopEscrow.MarketStatus memory s = escrow.marketStatus(TSLA);
        (uint256 price, uint256 updatedAt) = _feed();
        console2.log("block", block.number, "timestamp", block.timestamp);
        console2.log("feed price (8 dec)", price, "age s", block.timestamp - updatedAt);
        console2.log("pool price (8 dec)", s.poolPrice, "deviation bps", s.deviationBps);
        assertTrue(s.feedOk);
        assertEq(s.feedPrice, price);
        assertLt(s.deviationBps, 150, "real pool outside the 1.5% band at fork block");
    }

    function test_Fork_StopLossFillsThroughRealPool() public onlyFork {
        (uint256 price,) = _feed();
        uint256 amount = 1e18;
        deal(TSLA, alice, amount);

        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: escrow.KIND_STOP_LOSS(), triggerPrice: price, slippageBps: 100, trailBps: 0});
        bytes32 salt = keccak256("fork-salt");
        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 commitment = escrow.computeCommitment(alice, TSLA, amount, expiry, p, salt);

        vm.startPrank(alice);
        IERC20(TSLA).approve(address(escrow), amount);
        uint256 id = escrow.createOrder(TSLA, amount, commitment, expiry);
        vm.stopPrank();
        assertEq(IERC20(TSLA).balanceOf(address(escrow)), amount, "Stock Token escrow transfer failed");

        uint256 minOut = escrow.minOutFor(amount, price, 100, 1e20);
        vm.prank(agent);
        uint256 out = escrow.execute(id, p, salt);

        console2.log("sold 1 TSLA, USDG out (6 dec)", out, "minOut", minOut);
        assertGe(out, minOut);
        assertEq(IERC20(USDG).balanceOf(alice), out, "proceeds did not reach the owner");
        assertEq(IERC20(TSLA).balanceOf(address(escrow)), 0);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_Fork_CancelReturnsRealStockToken() public onlyFork {
        deal(TSLA, alice, 2e18);
        vm.startPrank(alice);
        IERC20(TSLA).approve(address(escrow), 2e18);
        uint256 id = escrow.createOrder(TSLA, 2e18, keccak256("c"), uint64(block.timestamp + 1 days));
        escrow.cancelOrder(id);
        vm.stopPrank();
        assertEq(IERC20(TSLA).balanceOf(alice), 2e18);
    }

    function test_Fork_StalenessGateMatchesFeedAge() public onlyFork {
        // Through the timelock, then back to the fork's time so the feed age is the real one.
        uint256 start = block.timestamp;
        vm.prank(admin);
        escrow.queueMarket(TSLA, _input(1 hours));
        vm.warp(start + escrow.changeDelay());
        vm.prank(admin);
        escrow.applyMarket(TSLA);
        vm.warp(start);
        (uint256 price, uint256 updatedAt) = _feed();
        uint256 age = block.timestamp - updatedAt;

        deal(TSLA, alice, 1e18);
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: escrow.KIND_STOP_LOSS(), triggerPrice: price, slippageBps: 100, trailBps: 0});
        uint64 expiry = uint64(block.timestamp + 1 days);
        bytes32 commitment = escrow.computeCommitment(alice, TSLA, 1e18, expiry, p, bytes32(0));
        vm.startPrank(alice);
        IERC20(TSLA).approve(address(escrow), 1e18);
        uint256 id = escrow.createOrder(TSLA, 1e18, commitment, expiry);
        vm.stopPrank();

        vm.prank(agent);
        if (age > 1 hours) {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.StalePrice.selector, updatedAt, 1 hours));
            escrow.execute(id, p, bytes32(0));
        } else {
            escrow.execute(id, p, bytes32(0));
        }
        console2.log("feed age s", age, "fresh under 1h gate", age <= 1 hours);
    }
}
