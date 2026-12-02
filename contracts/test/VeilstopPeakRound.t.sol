// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice A feed round published in the creation second, before the order, ends the previous round's
/// claim to be the latest at creation. Found by the internal audit of 2026-11-29: the older, higher round
/// was accepted as the peak and a trailing stop sold at once with no move since creation.
contract VeilstopPeakRoundTest is VeilstopEscrowBase {
    bytes32 internal constant SALT = keccak256("peak-same-second");

    function _trail(uint16 trailBps) internal pure returns (VeilstopEscrow.OrderParams memory) {
        return VeilstopEscrow.OrderParams({kind: 2, triggerPrice: 0, slippageBps: SLIPPAGE_BPS, trailBps: trailBps});
    }

    function test_Peak_RefusesARoundWhoseSuccessorSharesTheCreationSecond() public {
        vm.warp(block.timestamp + 1 minutes);
        _setPrice(tslaFeed, 420e8);
        (uint80 roundN,,,,) = tslaFeed.latestRoundData();
        vm.warp(block.timestamp + 10 minutes);
        _setPrice(tslaFeed, TSLA_PRICE);
        (uint80 roundNext,,,,) = tslaFeed.latestRoundData();

        // Same second as round N+1, after it: the price at creation is 388.
        uint256 id = _create(alice, address(tsla), 1e18, _trail(500), SALT);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, roundN));
        escrow.executeTrailing(id, _trail(500), SALT, roundN);

        // Round N+1 still counts on its own, and from it the price has not fallen at all.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, TSLA_PRICE, TSLA_PRICE, uint16(500)));
        escrow.executeTrailing(id, _trail(500), SALT, roundNext);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Open));
    }

    function test_Peak_AcceptsTheLatestRoundAtCreationWhenItsSuccessorComesLater() public {
        vm.warp(block.timestamp + 1 minutes);
        _setPrice(tslaFeed, 405e8);
        (uint80 roundN,,,,) = tslaFeed.latestRoundData();
        vm.warp(block.timestamp + 10 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(500), SALT);

        // The next round lands a second later at 384: 5.2 percent below 405, inside the pool band.
        vm.warp(block.timestamp + 1);
        _setPrice(tslaFeed, 384e8);
        vm.prank(agent);
        uint256 out = escrow.executeTrailing(id, _trail(500), SALT, roundN);
        assertGt(out, 0);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));
    }
}
