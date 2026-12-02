// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Open totals track the escrow balances, cancel survives every gate, and a reentrant token
/// cannot cancel during execute. From the internal audit of 2026-11-29.
contract VeilstopAccountingTest is VeilstopEscrowBase {
    function test_Check_OpenTotalsMatchBalancesAndCancelAlwaysWorks() public {
        uint64 expiry = _expiry();
        VeilstopEscrow.OrderParams memory sl = _params(0, 350e8, SLIPPAGE_BPS);
        VeilstopEscrow.OrderParams memory tp = _params(1, 450e8, SLIPPAGE_BPS);
        VeilstopEscrow.OrderParams memory bl = _params(3, 350e8, SLIPPAGE_BPS);

        // Sell and buy orders with the same numeric amount, token and expiry share no commitment
        // because kind differs, and _checkSide rejects a cross-side reveal.
        bytes32 cS = escrow.computeCommitment(alice, address(tsla), 1e6, expiry, sl, bytes32(0));
        bytes32 cB = escrow.computeCommitment(alice, address(tsla), 1e6, expiry, bl, bytes32(0));
        assertTrue(cS != cB);

        usdg.mint(alice, 10e6);
        vm.startPrank(alice);
        usdg.approve(address(escrow), type(uint256).max);
        uint256 s = escrow.createOrder(address(tsla), 1e6, cS, expiry);
        uint256 b = escrow.createBuyOrder(address(tsla), 1e6, cB, expiry);
        vm.stopPrank();
        uint256 br = _bracket(expiry, sl, tp);

        assertEq(escrow.openSell(address(tsla)), 2e18 + 1e6, "bracket counted once");
        assertEq(escrow.openBuy(address(tsla)), 1e6);
        assertEq(tsla.balanceOf(address(escrow)), escrow.openSell(address(tsla)));
        assertEq(usdg.balanceOf(address(escrow)), escrow.openBuy(address(tsla)));

        // Cross-side reveal of the buy params on the sell order fails.
        vm.prank(agent);
        vm.expectRevert();
        escrow.execute(s, bl, bytes32(0));

        // Close every gate: caps to zero, market disabled, paused, expired.
        vm.startPrank(admin);
        VeilstopEscrow.SideCaps memory zero;
        escrow.setCaps(address(tsla), zero, zero);
        escrow.disableMarket(address(tsla));
        escrow.pause();
        vm.stopPrank();
        vm.warp(expiry + 1);

        vm.startPrank(alice);
        escrow.cancelOrder(s);
        escrow.cancelOrder(b);
        escrow.cancelOrder(br);
        vm.stopPrank();
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(escrow.openBuy(address(tsla)), 0);
        assertEq(tsla.balanceOf(address(escrow)), 0);
        assertEq(usdg.balanceOf(address(escrow)), 0);
    }

    function _bracket(uint64 expiry, VeilstopEscrow.OrderParams memory sl, VeilstopEscrow.OrderParams memory tp)
        internal
        returns (uint256)
    {
        bytes32 a2 = escrow.computeCommitment(alice, address(tsla), 2e18, expiry, sl, bytes32(uint256(1)));
        bytes32 b2 = escrow.computeCommitment(alice, address(tsla), 2e18, expiry, tp, bytes32(uint256(2)));
        vm.prank(alice);
        return escrow.createBracket(address(tsla), 2e18, a2, b2, expiry);
    }

    function test_Check_ReentrantCancelDuringExecuteBlocked() public {
        VeilstopEscrow.OrderParams memory sl = _params(0, 400e8, SLIPPAGE_BPS);
        uint256 victimOther = _create(alice, address(evil), 1e18, _params(1, 999e8, SLIPPAGE_BPS), bytes32(uint256(7)));
        uint256 id = _create(alice, address(evil), 1e18, sl, bytes32(uint256(8)));
        // Hook fires on the escrow -> pool transfer inside the swap callback and tries a cancel.
        evil.arm(address(escrow), abi.encodeCall(VeilstopEscrow.cancelOrder, (victimOther)));
        vm.prank(agent);
        vm.expectRevert();
        escrow.execute(id, sl, bytes32(uint256(8)));
    }
}
