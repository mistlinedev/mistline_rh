// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {MockStockToken, FeeOnTransferToken} from "./mocks/Mocks.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

contract VeilstopEscrowTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    bytes32 internal constant SALT = keccak256("salt-1");

    // ---------------------------------------------------------------------------------------------
    // Setup sanity
    // ---------------------------------------------------------------------------------------------

    function test_Setup_PoolOrientationAndPrice() public view {
        assertTrue(escrow.getMarket(address(tsla)).tokenIsToken0, "TSLA should be token0");
        assertFalse(escrow.getMarket(address(nvda)).tokenIsToken0, "NVDA should be token1");

        VeilstopEscrow.MarketStatus memory ts = escrow.marketStatus(address(tsla));
        VeilstopEscrow.MarketStatus memory ns = escrow.marketStatus(address(nvda));
        assertApproxEqRel(ts.poolPrice, TSLA_PRICE, 1e14, "TSLA pool price within 0.01%");
        assertApproxEqRel(ns.poolPrice, NVDA_PRICE, 1e14, "NVDA pool price within 0.01%");
        assertTrue(ts.fresh && ts.withinBand && ts.feedOk && !ts.oraclePaused);
        assertTrue(ns.fresh && ns.withinBand && ns.feedOk && !ns.oraclePaused);
    }

    function test_MinOutFor_ConcreteValue() public view {
        // 1 TSLA at 388.00 with 100 bps slippage is 384.12 USDG.
        assertEq(escrow.minOutFor(1e18, TSLA_PRICE, 100, _scale()), 384_120_000);
    }

    // ---------------------------------------------------------------------------------------------
    // Create
    // ---------------------------------------------------------------------------------------------

    function test_CreateOrder_EscrowsTokens() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 380e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(alice, address(tsla), 10e18, expiry, p, SALT);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.OrderCreated(1, alice, address(tsla), 10e18, commitment, bytes32(0), expiry, false);
        vm.prank(alice);
        uint256 id = escrow.createOrder(address(tsla), 10e18, commitment, expiry);

        VeilstopEscrow.Order memory o = escrow.getOrder(id);
        assertEq(o.owner, alice);
        assertEq(o.token, address(tsla));
        assertEq(o.amount, 10e18);
        assertEq(o.expiry, expiry);
        assertEq(o.commitmentA, commitment);
        assertEq(o.commitmentB, bytes32(0));
        assertEq(uint8(o.status), uint8(VeilstopEscrow.Status.Open));
        assertEq(tsla.balanceOf(address(escrow)), 10e18);
        assertEq(tsla.balanceOf(alice), 990e18);
    }

    function test_CreateOrder_RevertsOnBadInput() public {
        uint64 expiry = _expiry();
        vm.startPrank(alice);
        vm.expectRevert(VeilstopEscrow.InvalidAmount.selector);
        escrow.createOrder(address(tsla), 0, SALT, expiry);

        vm.expectRevert(VeilstopEscrow.InvalidCommitment.selector);
        escrow.createOrder(address(tsla), 1e18, bytes32(0), expiry);

        vm.expectRevert(VeilstopEscrow.InvalidExpiry.selector);
        escrow.createOrder(address(tsla), 1e18, SALT, uint64(block.timestamp));

        vm.expectRevert(VeilstopEscrow.InvalidExpiry.selector);
        escrow.createOrder(address(tsla), 1e18, SALT, uint64(block.timestamp + 366 days));

        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(usdg)));
        escrow.createOrder(address(usdg), 1e18, SALT, expiry);
        vm.stopPrank();
    }

    function test_CreateOrder_RevertsWhenPausedOrMarketDisabled() public {
        vm.prank(admin);
        escrow.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.createOrder(address(tsla), 1e18, SALT, _expiry());

        vm.startPrank(admin);
        escrow.unpause();
        escrow.disableMarket(address(tsla));
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(tsla)));
        escrow.createOrder(address(tsla), 1e18, SALT, _expiry());
    }

    function test_CreateOrder_RevertsOnFeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken("Fee", "FEE");
        address pool = address(_pool(address(fot), TSLA_PRICE));
        vm.startPrank(admin);
        escrow.setMarket(address(fot), _marketInput(address(tslaFeed), pool, true));
        _openCaps(address(fot));
        vm.stopPrank();
        fot.mint(alice, 10e18);
        vm.startPrank(alice);
        fot.approve(address(escrow), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TransferAmountMismatch.selector, 0.99e18, 1e18));
        escrow.createOrder(address(fot), 1e18, SALT, _expiry());
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // Cancel
    // ---------------------------------------------------------------------------------------------

    function test_Cancel_ReturnsTokens() public {
        uint256 id = _create(alice, address(tsla), 10e18, _params(SL, 380e8, SLIPPAGE_BPS), SALT);
        vm.expectEmit(true, true, false, true, address(escrow));
        emit VeilstopEscrow.OrderCancelled(id, alice, 10e18);
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(tsla.balanceOf(alice), 1_000e18);
        assertEq(tsla.balanceOf(address(escrow)), 0);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Cancelled));
    }

    function test_Cancel_RevertsForNonOwnerAndTwice() public {
        uint256 id = _create(alice, address(tsla), 10e18, _params(SL, 380e8, SLIPPAGE_BPS), SALT);
        vm.prank(bob);
        vm.expectRevert(VeilstopEscrow.NotOrderOwner.selector);
        escrow.cancelOrder(id);

        vm.startPrank(alice);
        escrow.cancelOrder(id);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.cancelOrder(id);
        vm.stopPrank();
    }

    function test_Cancel_WorksWhenPausedExpiredAndMarketDisabled() public {
        uint256 id = _create(alice, address(tsla), 10e18, _params(SL, 380e8, SLIPPAGE_BPS), SALT);
        vm.startPrank(admin);
        escrow.pause();
        escrow.disableMarket(address(tsla));
        vm.stopPrank();
        vm.warp(block.timestamp + 31 days);
        assertTrue(escrow.isExpired(id));
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(tsla.balanceOf(alice), 1_000e18);
    }

    function test_Cancel_RevertsAfterExecution() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        _execute(id, p, SALT);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.cancelOrder(id);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: happy paths
    // ---------------------------------------------------------------------------------------------

    function test_Execute_StopLoss_TokenIsToken0() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        uint256 minOut = escrow.minOutFor(1e18, TSLA_PRICE, SLIPPAGE_BPS, _scale());

        vm.recordLogs();
        uint256 out = _execute(id, p, SALT);

        assertGe(out, minOut, "out below minOut");
        assertEq(usdg.balanceOf(alice), out, "proceeds go to the owner");
        assertEq(tsla.balanceOf(address(escrow)), 0);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        // Pool fee 0.30% plus about 0.1% impact, so the fill is near 386.4 USDG.
        assertApproxEqRel(out, 386.4e6, 2e15);
        _assertRevealed(id, p, SALT, out);
    }

    function test_Execute_StopLoss_TokenIsToken1() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, NVDA_PRICE, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(nvda), 2e18, p, SALT);
        uint256 minOut = escrow.minOutFor(2e18, NVDA_PRICE, SLIPPAGE_BPS, _scale());
        uint256 out = _execute(id, p, SALT);
        assertGe(out, minOut);
        assertEq(usdg.balanceOf(alice), out);
        assertEq(nvda.balanceOf(address(escrow)), 0);
    }

    function test_Execute_TakeProfit() public {
        VeilstopEscrow.OrderParams memory p = _params(TP, 380e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        uint256 out = _execute(id, p, SALT);
        assertGe(out, escrow.minOutFor(1e18, TSLA_PRICE, SLIPPAGE_BPS, _scale()));
    }

    function test_Execute_TriggerExactlyAtPrice() public {
        VeilstopEscrow.OrderParams memory sl = _params(SL, TSLA_PRICE, SLIPPAGE_BPS);
        VeilstopEscrow.OrderParams memory tp = _params(TP, TSLA_PRICE, SLIPPAGE_BPS);
        uint256 a = _create(alice, address(tsla), 1e18, sl, SALT);
        uint256 b = _create(alice, address(tsla), 1e18, tp, keccak256("salt-2"));
        _execute(a, sl, SALT);
        _execute(b, tp, keccak256("salt-2"));
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: commitment and access
    // ---------------------------------------------------------------------------------------------

    function test_Execute_RevertsForNonAgent() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(alice);
        vm.expectRevert(VeilstopEscrow.NotAgent.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsOnCommitmentMismatch() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);

        vm.startPrank(agent);
        vm.expectRevert(VeilstopEscrow.CommitmentMismatch.selector);
        escrow.execute(id, p, keccak256("wrong salt"));

        vm.expectRevert(VeilstopEscrow.CommitmentMismatch.selector);
        escrow.execute(id, _params(SL, 391e8, SLIPPAGE_BPS), SALT);

        vm.expectRevert(VeilstopEscrow.CommitmentMismatch.selector);
        escrow.execute(id, _params(TP, 390e8, SLIPPAGE_BPS), SALT);

        vm.expectRevert(VeilstopEscrow.CommitmentMismatch.selector);
        escrow.execute(id, _params(SL, 390e8, SLIPPAGE_BPS + 1), SALT);
        vm.stopPrank();
    }

    function test_Commitment_BindsOwnerTokenAmountAndExpiry() public view {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint64 e = _expiry();
        bytes32 base = escrow.computeCommitment(alice, address(tsla), 1e18, e, p, SALT);
        assertTrue(base != escrow.computeCommitment(bob, address(tsla), 1e18, e, p, SALT));
        assertTrue(base != escrow.computeCommitment(alice, address(nvda), 1e18, e, p, SALT));
        assertTrue(base != escrow.computeCommitment(alice, address(tsla), 2e18, e, p, SALT));
        assertTrue(base != escrow.computeCommitment(alice, address(tsla), 1e18, e + 1, p, SALT));
    }

    function test_Execute_CopiedCommitmentCannotBeExecutedWithVictimParams() public {
        // Bob copies Alice's commitment into his own order. The commitment binds the owner, so the
        // revealed parameters of Alice's leg can never execute Bob's order.
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 aliceCommitment = escrow.computeCommitment(alice, address(tsla), 1e18, expiry, p, SALT);
        vm.prank(bob);
        uint256 bobId = escrow.createOrder(address(tsla), 1e18, aliceCommitment, expiry);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.CommitmentMismatch.selector);
        escrow.execute(bobId, p, SALT);
    }

    function test_Execute_RevertsOnInvalidKind() public {
        VeilstopEscrow.OrderParams memory p = _params(7, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, uint8(7)));
        escrow.execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: trigger validation
    // ---------------------------------------------------------------------------------------------

    function test_Execute_RevertsWhenStopNotMet() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 380e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, 380e8));
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsWhenTakeProfitNotMet() public {
        VeilstopEscrow.OrderParams memory p = _params(TP, 400e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, 400e8));
        escrow.execute(id, p, SALT);
    }

    function testFuzz_StopLossFiresOnlyAtOrBelowTrigger(uint256 trigger) public {
        trigger = bound(trigger, TSLA_PRICE - 20e8, TSLA_PRICE + 20e8);
        VeilstopEscrow.OrderParams memory p = _params(SL, trigger, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        if (TSLA_PRICE <= trigger) {
            escrow.execute(id, p, SALT);
            assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        } else {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, trigger));
            escrow.execute(id, p, SALT);
        }
    }

    function testFuzz_TakeProfitFiresOnlyAtOrAboveTrigger(uint256 trigger) public {
        trigger = bound(trigger, TSLA_PRICE - 20e8, TSLA_PRICE + 20e8);
        VeilstopEscrow.OrderParams memory p = _params(TP, trigger, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        if (TSLA_PRICE >= trigger) {
            escrow.execute(id, p, SALT);
            assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        } else {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, trigger));
            escrow.execute(id, p, SALT);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: freshness gate
    // ---------------------------------------------------------------------------------------------

    function test_Execute_RevertsOnStalePrice() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        uint256 updatedAt = block.timestamp;
        vm.warp(block.timestamp + MAX_STALENESS + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.StalePrice.selector, updatedAt, MAX_STALENESS));
        escrow.execute(id, p, SALT);
    }

    function test_Execute_AcceptsPriceExactlyAtMaxStaleness() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.warp(block.timestamp + MAX_STALENESS);
        _execute(id, p, SALT);
    }

    function test_Execute_RevertsOnFrozenWeekendPrice() public {
        // Friday print crosses the stop, then the feed holds it all weekend.
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.StalePrice.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsOnNonPositiveOrFutureAnswer() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);

        tslaFeed.set(0, block.timestamp);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.InvalidPrice.selector);
        escrow.execute(id, p, SALT);

        tslaFeed.set(-1, block.timestamp);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.InvalidPrice.selector);
        escrow.execute(id, p, SALT);

        tslaFeed.set(int256(TSLA_PRICE), block.timestamp + 1);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.InvalidPrice.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsWhenOraclePaused() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        tsla.setOraclePaused(true);
        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.OraclePaused.selector);
        escrow.execute(id, p, SALT);
        assertTrue(escrow.marketStatus(address(tsla)).oraclePaused);

        tsla.setOraclePaused(false);
        _execute(id, p, SALT);
    }

    function test_SetMarket_RequiresOraclePausedWhenChecked() public {
        tsla.setPauseSupported(false);
        vm.prank(admin);
        vm.expectRevert("oraclePaused unsupported");
        escrow.queueMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        // Testnet faucet tokens revert on oraclePaused, so the check is switched off for them.
        _reconfigure(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), false));

        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        _execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: pool band and slippage
    // ---------------------------------------------------------------------------------------------

    function test_Execute_RevertsWhenPoolOutsideBand() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        // Pool trades 2% above the feed, the band is 1.5%.
        helper.moveTo(tslaPool, _sqrtPriceX96((TSLA_PRICE * 102) / 100, true));
        assertFalse(escrow.marketStatus(address(tsla)).withinBand);
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.PoolDeviation.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsWhenPoolBelowBandOnToken1Pool() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, NVDA_PRICE, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(nvda), 1e18, p, SALT);
        helper.moveTo(nvdaPool, _sqrtPriceX96((NVDA_PRICE * 98) / 100, false));
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.PoolDeviation.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Execute_PassesInsideBand() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, 300);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        helper.moveTo(tslaPool, _sqrtPriceX96((TSLA_PRICE * 101) / 100, true));
        assertTrue(escrow.marketStatus(address(tsla)).withinBand);
        _execute(id, p, SALT);
    }

    function test_Execute_RevertsWhenSwapMissesMinOut() public {
        // 100 TSLA into a pool holding about 1,000 TSLA moves the price about 10%.
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 100e18, p, SALT);
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.SlippageExceeded.selector);
        escrow.execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open), "order stays open after a failed fill");
        assertEq(tsla.balanceOf(address(escrow)), 100e18);
    }

    function test_Execute_RevertsWhenSlippageAboveMarketCap() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, MAX_SLIPPAGE_BPS + 1);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(VeilstopEscrow.SlippageTooHigh.selector, MAX_SLIPPAGE_BPS + 1, MAX_SLIPPAGE_BPS)
        );
        escrow.execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: lifecycle
    // ---------------------------------------------------------------------------------------------

    function test_Execute_RevertsOnDoubleExecution() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        _execute(id, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsAfterCancel() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        vm.prank(alice);
        escrow.cancelOrder(id);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsOnUnknownOrder() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.None));
        escrow.execute(42, _params(SL, 390e8, SLIPPAGE_BPS), SALT);
    }

    function test_Execute_RevertsAfterExpiry() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        uint64 expiry = escrow.getOrder(id).expiry;
        vm.warp(expiry + 1);
        _setPrice(tslaFeed, TSLA_PRICE);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderExpired.selector, expiry));
        escrow.execute(id, p, SALT);
    }

    function test_Execute_RevertsWhenPausedOrMarketDisabled() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);

        vm.prank(admin);
        escrow.pause();
        vm.prank(agent);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.execute(id, p, SALT);

        vm.startPrank(admin);
        escrow.unpause();
        escrow.disableMarket(address(tsla));
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(tsla)));
        escrow.execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // OCO bracket
    // ---------------------------------------------------------------------------------------------

    function _bracket()
        internal
        returns (uint256 id, VeilstopEscrow.OrderParams memory sl, VeilstopEscrow.OrderParams memory tp)
    {
        sl = _params(SL, 370e8, SLIPPAGE_BPS);
        tp = _params(TP, 400e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 cA = escrow.computeCommitment(alice, address(tsla), 5e18, expiry, sl, keccak256("sl"));
        bytes32 cB = escrow.computeCommitment(alice, address(tsla), 5e18, expiry, tp, keccak256("tp"));
        vm.prank(alice);
        id = escrow.createBracket(address(tsla), 5e18, cA, cB, expiry);
    }

    function test_Bracket_EscrowsOnce() public {
        (uint256 id,,) = _bracket();
        assertEq(tsla.balanceOf(address(escrow)), 5e18);
        assertTrue(escrow.getOrder(id).commitmentB != bytes32(0));
    }

    function test_Bracket_TakeProfitLegClosesStopLeg() public {
        (uint256 id, VeilstopEscrow.OrderParams memory sl, VeilstopEscrow.OrderParams memory tp) = _bracket();
        // Price rises through the take-profit.
        helper.moveTo(tslaPool, _sqrtPriceX96(401e8, true));
        _setPrice(tslaFeed, 401e8);
        _execute(id, tp, keccak256("tp"));
        assertEq(tsla.balanceOf(address(escrow)), 0);

        // Price then falls through the stop. The stop leg must not execute.
        helper.moveTo(tslaPool, _sqrtPriceX96(369e8, true));
        _setPrice(tslaFeed, 369e8);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.execute(id, sl, keccak256("sl"));
    }

    function test_Bracket_StopLegExecutes() public {
        (uint256 id, VeilstopEscrow.OrderParams memory sl,) = _bracket();
        helper.moveTo(tslaPool, _sqrtPriceX96(369e8, true));
        _setPrice(tslaFeed, 369e8);
        uint256 out = _execute(id, sl, keccak256("sl"));
        assertGe(out, escrow.minOutFor(5e18, 369e8, SLIPPAGE_BPS, _scale()));
    }

    function test_Bracket_CancelReturnsOneDeposit() public {
        (uint256 id,,) = _bracket();
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(tsla.balanceOf(alice), 1_000e18);
    }

    function test_Bracket_RevertsOnMissingOrEqualCommitments() public {
        uint64 expiry = _expiry();
        vm.startPrank(alice);
        vm.expectRevert(VeilstopEscrow.InvalidCommitment.selector);
        escrow.createBracket(address(tsla), 1e18, SALT, bytes32(0), expiry);
        vm.expectRevert(VeilstopEscrow.InvalidCommitment.selector);
        escrow.createBracket(address(tsla), 1e18, SALT, SALT, expiry);
        vm.expectRevert(VeilstopEscrow.InvalidCommitment.selector);
        escrow.createBracket(address(tsla), 1e18, bytes32(0), SALT, expiry);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // Reentrancy and callback
    // ---------------------------------------------------------------------------------------------

    function test_Reentrancy_CancelCannotReenter() public {
        uint256 id = _create(alice, address(evil), 1e18, _params(SL, 390e8, SLIPPAGE_BPS), SALT);
        evil.arm(address(escrow), abi.encodeCall(VeilstopEscrow.cancelOrder, (id)));
        vm.prank(alice);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        escrow.cancelOrder(id);
        assertEq(evil.balanceOf(address(escrow)), 1e18);
    }

    function test_Reentrancy_ExecuteCannotReenter() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(evil), 1e18, p, SALT);
        // The hook fires on the escrow to pool transfer inside the swap callback.
        evil.arm(address(escrow), abi.encodeCall(VeilstopEscrow.cancelOrder, (id)));
        vm.prank(agent);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        escrow.execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open));
    }

    function test_Callback_RejectsOutsideSwap() public {
        vm.expectRevert(VeilstopEscrow.UnexpectedCallback.selector);
        escrow.uniswapV3SwapCallback(1e18, -1, "");
        vm.prank(address(tslaPool));
        vm.expectRevert(VeilstopEscrow.UnexpectedCallback.selector);
        escrow.uniswapV3SwapCallback(1e18, -1, "");
    }

    // ---------------------------------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------------------------------

    function test_Admin_OnlyOwner() public {
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.queueAgent(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.applyAgent();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.cancelAgentChange();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.setMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.queueMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.applyMarket(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.cancelMarketChange(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.disableMarket(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.pause();
        vm.stopPrank();
    }

    function test_Admin_QueueAgent_RejectsZeroAddress() public {
        vm.prank(admin);
        vm.expectRevert(VeilstopEscrow.ZeroAddress.selector);
        escrow.queueAgent(address(0));
    }

    function test_Admin_TwoStepOwnership() public {
        vm.prank(admin);
        escrow.transferOwnership(bob);
        assertEq(escrow.owner(), admin, "owner unchanged until accepted");
        vm.prank(bob);
        escrow.acceptOwnership();
        assertEq(escrow.owner(), bob);
    }

    function test_SetMarket_RejectsBadConfig() public {
        vm.startPrank(admin);
        // Pool pairs NVDA, not TSLA.
        vm.expectRevert(VeilstopEscrow.InvalidMarketConfig.selector);
        escrow.queueMarket(address(tsla), _marketInput(address(tslaFeed), address(nvdaPool), true));

        VeilstopEscrow.MarketInput memory input = _marketInput(address(tslaFeed), address(tslaPool), true);
        input.maxStaleness = 0;
        vm.expectRevert(VeilstopEscrow.InvalidMarketConfig.selector);
        escrow.queueMarket(address(tsla), input);

        input = _marketInput(address(tslaFeed), address(tslaPool), true);
        input.maxDeviationBps = 0;
        vm.expectRevert(VeilstopEscrow.InvalidMarketConfig.selector);
        escrow.queueMarket(address(tsla), input);

        input = _marketInput(address(tslaFeed), address(tslaPool), true);
        input.maxSlippageBps = 10_000;
        vm.expectRevert(VeilstopEscrow.InvalidMarketConfig.selector);
        escrow.queueMarket(address(tsla), input);

        input = _marketInput(address(0), address(tslaPool), true);
        vm.expectRevert(VeilstopEscrow.ZeroAddress.selector);
        escrow.queueMarket(address(tsla), input);

        // A first configuration goes through the same checks.
        MockStockToken amd = new MockStockToken("AMD", "AMD");
        vm.expectRevert(VeilstopEscrow.InvalidMarketConfig.selector);
        escrow.setMarket(address(amd), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.stopPrank();
    }

    function test_Constructor_RejectsZeroAddresses() public {
        vm.expectRevert(VeilstopEscrow.ZeroAddress.selector);
        new VeilstopEscrow(admin, address(0), agent, CHANGE_DELAY);
        vm.expectRevert(VeilstopEscrow.ZeroAddress.selector);
        new VeilstopEscrow(admin, address(usdg), address(0), CHANGE_DELAY);
    }

    // ---------------------------------------------------------------------------------------------
    // Accounting fuzz
    // ---------------------------------------------------------------------------------------------

    function testFuzz_EscrowHoldsExactlyOpenOrders(uint96[6] memory amounts, uint8 cancelMask, uint8 executeMask)
        public
    {
        uint256[6] memory ids;
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        for (uint256 i; i < 6; ++i) {
            uint256 amount = bound(amounts[i], 1, 2e18);
            amounts[i] = uint96(amount);
            ids[i] = _create(alice, address(tsla), amount, p, bytes32(i + 1));
        }
        uint256 open;
        for (uint256 i; i < 6; ++i) {
            if ((cancelMask >> i) & 1 == 1) {
                vm.prank(alice);
                escrow.cancelOrder(ids[i]);
            } else if ((executeMask >> i) & 1 == 1) {
                _execute(ids[i], p, bytes32(i + 1));
                // Reset the pool so earlier fills do not push later ones out of the band.
                helper.moveTo(tslaPool, _sqrtPriceX96(TSLA_PRICE, true));
            } else {
                open += amounts[i];
            }
        }
        assertEq(tsla.balanceOf(address(escrow)), open);
    }

    // ---------------------------------------------------------------------------------------------
    // Event decoding
    // ---------------------------------------------------------------------------------------------

    function _assertRevealed(uint256 id, VeilstopEscrow.OrderParams memory p, bytes32 salt, uint256 out) internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = VeilstopEscrow.OrderExecuted.selector;
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(escrow) || logs[i].topics[0] != sig) continue;
            found = true;
            assertEq(uint256(logs[i].topics[1]), id);
            (VeilstopEscrow.OrderParams memory got, bytes32 gotSalt, VeilstopEscrow.ExecutionReport memory r) =
                abi.decode(logs[i].data, (VeilstopEscrow.OrderParams, bytes32, VeilstopEscrow.ExecutionReport));
            assertEq(got.kind, p.kind);
            assertEq(got.triggerPrice, p.triggerPrice);
            assertEq(got.slippageBps, p.slippageBps);
            assertEq(gotSalt, salt);
            assertEq(r.feedPrice, TSLA_PRICE);
            assertEq(r.amountOut, out);
            assertEq(r.commitment, escrow.getOrder(id).commitmentA);
        }
        assertTrue(found, "OrderExecuted not emitted");
    }
}
