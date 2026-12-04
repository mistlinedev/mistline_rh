// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Audit F9-04: renounceOwnership is disabled, so a paused escrow can always be unpaused and
/// ownership moves only by the two-step handover.
contract VeilstopOwnershipTest is VeilstopEscrowBase {
    function test_RenounceOwnership_RevertsForTheOwner() public {
        vm.prank(admin);
        vm.expectRevert(VeilstopEscrow.RenounceDisabled.selector);
        escrow.renounceOwnership();
        assertEq(escrow.owner(), admin);
    }

    function test_RenounceOwnership_RevertsForAnyone() public {
        vm.prank(alice);
        vm.expectRevert(VeilstopEscrow.RenounceDisabled.selector);
        escrow.renounceOwnership();
        assertEq(escrow.owner(), admin);
    }

    /// The F9-04 PoC path: pause, then try to renounce. The owner stays and can unpause.
    function test_RenounceOwnership_PausedEscrowCanStillBeUnpaused() public {
        vm.startPrank(admin);
        escrow.pause();
        vm.expectRevert(VeilstopEscrow.RenounceDisabled.selector);
        escrow.renounceOwnership();
        escrow.unpause();
        vm.stopPrank();
        assertEq(escrow.owner(), admin);
        assertFalse(escrow.paused());
    }

    function test_TwoStepHandover_StillWorks() public {
        address next = makeAddr("next-admin");
        vm.prank(admin);
        escrow.transferOwnership(next);
        assertEq(escrow.owner(), admin);
        assertEq(escrow.pendingOwner(), next);
        vm.prank(next);
        escrow.acceptOwnership();
        assertEq(escrow.owner(), next);
    }
}
