// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Private buy orders: USDG escrowed behind a hidden buy limit or buy stop.
contract VeilstopBuyTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    uint8 internal constant TS = 2;
    uint8 internal constant BUY_LIMIT = 3;
    uint8 internal constant BUY_STOP = 4;
    bytes32 internal constant SALT = keccak256("buy-1");
    uint256 internal constant SPEND = 388e6;

    function setUp() public override {
        super.setUp();
        _fundUsdg(alice);
        _fundUsdg(bob);
    }

    function _fundUsdg(address user) internal {
        usdg.mint(user, 1_000_000e6);
        vm.prank(user);
        usdg.approve(address(escrow), type(uint256).max);
    }

    /// @dev Creates a buy order as `user`. The commitment is computed before the prank.
    function _createBuy(address user, address token, uint256 usdgAmount, VeilstopEscrow.OrderParams memory p, bytes32 salt)
        internal
        returns (uint256 orderId)
    {
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(user, token, usdgAmount, expiry, p, salt);
        vm.prank(user);
        orderId = escrow.createBuyOrder(token, usdgAmount, commitment, expiry);
    }

    // ---------------------------------------------------------------------------------------------
    // Create and cancel
    // ---------------------------------------------------------------------------------------------

    function test_Buy_CreateEscrowsUsdg() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 380e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(alice, address(tsla), SPEND, expiry, p, SALT);
        uint256 before = usdg.balanceOf(alice);
        uint256 tslaBefore = tsla.balanceOf(alice);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.OrderCreated(1, alice, address(tsla), SPEND, commitment, bytes32(0), expiry, true);
        vm.prank(alice);
        uint256 id = escrow.createBuyOrder(address(tsla), SPEND, commitment, expiry);

        VeilstopEscrow.Order memory o = escrow.getOrder(id);
        assertTrue(o.buy);
        assertEq(o.token, address(tsla));
        assertEq(o.amount, SPEND);
        assertEq(usdg.balanceOf(address(escrow)), SPEND);
        assertEq(usdg.balanceOf(alice), before - SPEND);
        assertEq(tsla.balanceOf(alice), tslaBefore, "no stock token moves on a buy");
    }

    function test_Buy_CreateRevertsOnBadInput() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 380e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), SPEND, expiry, p, SALT);
        vm.startPrank(alice);
        vm.expectRevert(VeilstopEscrow.InvalidAmount.selector);
        escrow.createBuyOrder(address(tsla), 0, c, expiry);
        vm.expectRevert(VeilstopEscrow.InvalidCommitment.selector);
        escrow.createBuyOrder(address(tsla), SPEND, bytes32(0), expiry);
        vm.expectRevert(VeilstopEscrow.InvalidExpiry.selector);
        escrow.createBuyOrder(address(tsla), SPEND, c, uint64(block.timestamp));
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(usdg)));
        escrow.createBuyOrder(address(usdg), SPEND, c, expiry);
        vm.stopPrank();
    }

    function test_Buy_CreateRevertsWhenPaused() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 380e8, SLIPPAGE_BPS);
        vm.prank(admin);
        escrow.pause();
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), SPEND, expiry, p, SALT);
        vm.prank(alice);
        vm.expectRevert();
        escrow.createBuyOrder(address(tsla), SPEND, c, expiry);
    }

    function test_Buy_CancelReturnsUsdgEvenWhenPaused() public {
        uint256 before = usdg.balanceOf(alice);
        uint256 id = _createBuy(alice, address(tsla), SPEND, _params(BUY_STOP, 400e8, SLIPPAGE_BPS), SALT);
        vm.prank(admin);
        escrow.pause();
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(usdg.balanceOf(alice), before);
        assertEq(usdg.balanceOf(address(escrow)), 0);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Cancelled));
    }

    function test_Buy_CancelLeavesSellOrdersAlone() public {
        uint256 sellId = _create(alice, address(tsla), 2e18, _params(SL, 380e8, SLIPPAGE_BPS), SALT);
        uint256 buyId = _createBuy(alice, address(tsla), SPEND, _params(BUY_LIMIT, 380e8, SLIPPAGE_BPS), SALT);
        vm.startPrank(alice);
        escrow.cancelOrder(buyId);
        vm.stopPrank();
        assertEq(tsla.balanceOf(address(escrow)), 2e18, "the sell deposit stays");
        assertEq(uint8(_status(sellId)), uint8(VeilstopEscrow.Status.Open));
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: happy paths in both pool orientations
    // ---------------------------------------------------------------------------------------------

    function test_Buy_LimitFires_TokenIsToken0() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        uint256 tslaBefore = tsla.balanceOf(alice);
        uint256 minOut = escrow.minOutForBuy(SPEND, TSLA_PRICE, SLIPPAGE_BPS, _scale());

        vm.recordLogs();
        uint256 out = _execute(id, p, SALT);

        assertGe(out, minOut, "out below minOut");
        assertEq(tsla.balanceOf(alice) - tslaBefore, out, "shares go to the owner");
        assertEq(usdg.balanceOf(address(escrow)), 0, "all escrowed USDG spent");
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        // 388 USDG at 388 minus the 0.30% pool fee and about 0.1% impact is close to 0.996 TSLA.
        assertApproxEqRel(out, 0.996e18, 2e15);
        _assertBuyRevealed(id, p, out, minOut);
    }

    function test_Buy_StopFires_TokenIsToken1() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, NVDA_PRICE, SLIPPAGE_BPS);
        uint256 spend = 330e6;
        uint256 id = _createBuy(alice, address(nvda), spend, p, SALT);
        uint256 before = nvda.balanceOf(alice);
        uint256 out = _execute(id, p, SALT);
        assertGe(out, escrow.minOutForBuy(spend, NVDA_PRICE, SLIPPAGE_BPS, _scale()));
        assertEq(nvda.balanceOf(alice) - before, out);
        assertApproxEqRel(out, 1.992e18, 3e15);
        assertEq(usdg.balanceOf(address(escrow)), 0);
    }

    function test_Buy_LimitTriggerExactlyAtPrice() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, TSLA_PRICE, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        _execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_MinOutForBuy_ConcreteValue() public view {
        // 388 USDG at 388.00000000 with 1% slippage: 0.99 TSLA.
        assertEq(escrow.minOutForBuy(388e6, 388e8, 100, _scale()), 0.99e18);
        // Rounds down.
        assertEq(escrow.minOutForBuy(1, 3e8, 0, _scale()), 333333333333);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: triggers and sides
    // ---------------------------------------------------------------------------------------------

    function test_Buy_RevertsWhenLimitNotMet() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 380e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, 380e8));
        escrow.execute(id, p, SALT);
    }

    function test_Buy_RevertsWhenStopNotMet() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, 400e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, 400e8));
        escrow.execute(id, p, SALT);
    }

    function testFuzz_BuyLimitFiresOnlyAtOrBelowTrigger(uint256 trigger) public {
        trigger = bound(trigger, TSLA_PRICE - 20e8, TSLA_PRICE + 20e8);
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, trigger, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.prank(agent);
        if (TSLA_PRICE <= trigger) {
            escrow.execute(id, p, SALT);
            assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        } else {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, trigger));
            escrow.execute(id, p, SALT);
        }
    }

    function testFuzz_BuyStopFiresOnlyAtOrAboveTrigger(uint256 trigger) public {
        trigger = bound(trigger, TSLA_PRICE - 20e8, TSLA_PRICE + 20e8);
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, trigger, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.prank(agent);
        if (TSLA_PRICE >= trigger) {
            escrow.execute(id, p, SALT);
            assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        } else {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, trigger));
            escrow.execute(id, p, SALT);
        }
    }

    function test_Buy_SellKindsRevertOnBuyOrder() public {
        uint8[2] memory kinds = [SL, TP];
        for (uint256 i; i < kinds.length; ++i) {
            VeilstopEscrow.OrderParams memory p = _params(kinds[i], 390e8, SLIPPAGE_BPS);
            uint256 id = _createBuy(alice, address(tsla), SPEND, p, bytes32(i + 1));
            vm.prank(agent);
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, kinds[i]));
            escrow.execute(id, p, bytes32(i + 1));
        }
    }

    function test_Buy_TrailingRevertsOnBuyOrder() public {
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: TS, triggerPrice: 0, slippageBps: SLIPPAGE_BPS, trailBps: 500});
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        (uint80 round,,,,) = tslaFeed.latestRoundData();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, TS));
        escrow.executeTrailing(id, p, SALT, round);
    }

    function test_Buy_BuyKindsRevertOnSellOrder() public {
        uint8[2] memory kinds = [BUY_LIMIT, BUY_STOP];
        for (uint256 i; i < kinds.length; ++i) {
            VeilstopEscrow.OrderParams memory p = _params(kinds[i], TSLA_PRICE, SLIPPAGE_BPS);
            uint256 id = _create(alice, address(tsla), 1e18, p, bytes32(i + 1));
            vm.prank(agent);
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, kinds[i]));
            escrow.execute(id, p, bytes32(i + 1));
        }
    }

    function test_Buy_RevertsForNonAgent() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.prank(alice);
        vm.expectRevert(VeilstopEscrow.NotAgent.selector);
        escrow.execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // Execute: gates
    // ---------------------------------------------------------------------------------------------

    function test_Buy_RevertsOnStalePrice() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        vm.warp(block.timestamp + MAX_STALENESS + 1);
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.StalePrice.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Buy_RevertsWhenPoolOutsideBand() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, 380e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        helper.moveTo(tslaPool, _sqrtPriceX96((TSLA_PRICE * 102) / 100, true));
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.PoolDeviation.selector);
        escrow.execute(id, p, SALT);
    }

    function test_Buy_RevertsWhenSwapMissesMinOut() public {
        // 40,000 USDG into a pool holding about 388,000 USDG moves the price about 10%.
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), 40_000e6, p, SALT);
        vm.prank(agent);
        vm.expectPartialRevert(VeilstopEscrow.SlippageExceeded.selector);
        escrow.execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open), "order stays open after a failed fill");
        assertEq(usdg.balanceOf(address(escrow)), 40_000e6);
    }

    function test_Buy_RevertsAfterCancelAndOnDoubleExecution() public {
        VeilstopEscrow.OrderParams memory p = _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
        uint256 id = _createBuy(alice, address(tsla), SPEND, p, SALT);
        _execute(id, p, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.execute(id, p, SALT);

        uint256 id2 = _createBuy(alice, address(tsla), SPEND, p, bytes32(uint256(2)));
        vm.prank(alice);
        escrow.cancelOrder(id2);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.execute(id2, p, bytes32(uint256(2)));
    }

    // ---------------------------------------------------------------------------------------------
    // Accounting fuzz: buy and sell orders share one escrow
    // ---------------------------------------------------------------------------------------------

    /// @dev A fill spends only its own deposit: after any mix of buy and sell orders being cancelled or
    /// executed, the escrow holds exactly the USDG of open buys and the TSLA of open sells.
    function testFuzz_EscrowHoldsExactlyOpenBuysAndSells(
        uint96[6] memory amounts,
        uint8 buyMask,
        uint8 cancelMask,
        uint8 executeMask
    ) public {
        uint256[6] memory ids;
        bool[6] memory isBuy;
        for (uint256 i; i < 6; ++i) {
            isBuy[i] = (buyMask >> i) & 1 == 1;
            uint256 amount = isBuy[i] ? bound(amounts[i], 1, 800e6) : bound(amounts[i], 1, 2e18);
            amounts[i] = uint96(amount);
            ids[i] = isBuy[i]
                ? _createBuy(alice, address(tsla), amount, _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS), bytes32(i + 1))
                : _create(alice, address(tsla), amount, _params(SL, 390e8, SLIPPAGE_BPS), bytes32(i + 1));
        }
        uint256 openUsdg;
        uint256 openTsla;
        for (uint256 i; i < 6; ++i) {
            if ((cancelMask >> i) & 1 == 1) {
                vm.prank(alice);
                escrow.cancelOrder(ids[i]);
            } else if ((executeMask >> i) & 1 == 1) {
                _executeDust(ids[i], isBuy[i] ? BUY_LIMIT : SL, bytes32(i + 1));
                helper.moveTo(tslaPool, _sqrtPriceX96(TSLA_PRICE, true));
            } else if (isBuy[i]) {
                openUsdg += amounts[i];
            } else {
                openTsla += amounts[i];
            }
        }
        // A dust fill whose minOut rounds to zero can still revert in the pool, then the order stays open.
        for (uint256 i; i < 6; ++i) {
            if (_status(ids[i]) == VeilstopEscrow.Status.Open && (executeMask >> i) & 1 == 1 && (cancelMask >> i) & 1 == 0)
            {
                if (isBuy[i]) openUsdg += amounts[i];
                else openTsla += amounts[i];
            }
        }
        assertEq(usdg.balanceOf(address(escrow)), openUsdg, "USDG held");
        assertEq(tsla.balanceOf(address(escrow)), openTsla, "TSLA held");
    }

    /// @dev Executes and tolerates the pool's own reverts on dust amounts (a zero output swap).
    function _executeDust(uint256 id, uint8 kind, bytes32 salt) internal {
        VeilstopEscrow.OrderParams memory p = _params(kind, 390e8, SLIPPAGE_BPS);
        vm.prank(agent);
        try escrow.execute(id, p, salt) {} catch {}
    }

    // ---------------------------------------------------------------------------------------------
    // Event decoding
    // ---------------------------------------------------------------------------------------------

    function _assertBuyRevealed(uint256 id, VeilstopEscrow.OrderParams memory p, uint256 out, uint256 minOut) internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(escrow) || logs[i].topics[0] != VeilstopEscrow.OrderExecuted.selector) continue;
            found = true;
            assertEq(uint256(logs[i].topics[1]), id);
            (VeilstopEscrow.OrderParams memory got,, VeilstopEscrow.ExecutionReport memory r) =
                abi.decode(logs[i].data, (VeilstopEscrow.OrderParams, bytes32, VeilstopEscrow.ExecutionReport));
            assertEq(got.kind, p.kind);
            assertEq(got.triggerPrice, p.triggerPrice);
            assertEq(r.minOut, minOut);
            assertEq(r.amountOut, out);
        }
        assertTrue(found, "OrderExecuted not emitted");
    }
}
