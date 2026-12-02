// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {MockAggregator} from "./mocks/Mocks.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Exposes the trailing stop internals for fuzzing without a pool.
contract TrailHarness is VeilstopEscrow {
    constructor(address usdg_) VeilstopEscrow(msg.sender, usdg_, msg.sender, 0) {}

    function peakPrice(address feed, address startFeed, uint80 startRound, uint64 createdAt, uint80 roundId)
        external
        view
        returns (uint256)
    {
        return _peakPrice(feed, startFeed, startRound, createdAt, roundId);
    }

    function checkTrail(OrderParams calldata params, uint256 feedPrice, uint256 peak) external pure {
        _checkTrail(params, feedPrice, peak);
    }
}

contract VeilstopTrailingTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TS = 2;
    uint16 internal constant TRAIL_BPS = 500;
    bytes32 internal constant SALT = keccak256("trail-1");

    function _trail(uint16 trailBps) internal pure returns (VeilstopEscrow.OrderParams memory) {
        return VeilstopEscrow.OrderParams({kind: TS, triggerPrice: 0, slippageBps: SLIPPAGE_BPS, trailBps: trailBps});
    }

    /// @dev Moves feed and pool together after a short wait, so each push is a new, fresh round.
    function _move(uint256 price) internal returns (uint80 roundId) {
        vm.warp(block.timestamp + 5 minutes);
        helper.moveTo(tslaPool, _sqrtPriceX96(price, true));
        _setPrice(tslaFeed, price);
        (roundId,,,,) = tslaFeed.latestRoundData();
    }

    function _latestRound() internal view returns (uint80 roundId) {
        (roundId,,,,) = tslaFeed.latestRoundData();
    }

    function _executeTrailing(uint256 id, VeilstopEscrow.OrderParams memory p, bytes32 salt, uint80 peak)
        internal
        returns (uint256)
    {
        vm.prank(agent);
        return escrow.executeTrailing(id, p, salt, peak);
    }

    // ---------------------------------------------------------------------------------------------
    // Happy paths
    // ---------------------------------------------------------------------------------------------

    function test_Trailing_FiresAfterRiseAndFall() public {
        vm.warp(block.timestamp + 1 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        VeilstopEscrow.Order memory stored = escrow.getOrder(id);
        assertEq(stored.createdAt, block.timestamp, "createdAt stored");
        assertEq(stored.startFeed, address(tslaFeed), "startFeed stored");
        assertEq(stored.startRound, _latestRound(), "startRound stored");
        assertEq(stored.maxSlippageBps, MAX_SLIPPAGE_BPS, "slippage limit stored");

        uint80 peak = _move(420e8);
        _move(410e8);
        _move(399e8); // exactly 5 percent below 420

        vm.recordLogs();
        uint256 out = _executeTrailing(id, _trail(TRAIL_BPS), SALT, peak);
        assertGe(out, escrow.minOutFor(1e18, 399e8, SLIPPAGE_BPS, _scale()));
        assertEq(usdg.balanceOf(alice), out);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));

        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != VeilstopEscrow.OrderExecuted.selector) continue;
            found = true;
            (VeilstopEscrow.OrderParams memory got,, VeilstopEscrow.ExecutionReport memory r) =
                abi.decode(logs[i].data, (VeilstopEscrow.OrderParams, bytes32, VeilstopEscrow.ExecutionReport));
            assertEq(got.kind, TS);
            assertEq(got.trailBps, TRAIL_BPS);
            assertEq(r.peakRoundId, peak);
            assertEq(r.peakPrice, 420e8);
            assertEq(r.feedPrice, 399e8);
        }
        assertTrue(found, "OrderExecuted not emitted");
    }

    function test_Trailing_RevertsOneUnitAbovePeakMinusTrail() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        uint80 peak = _move(420e8);
        _move(399e8 + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, 399e8 + 1, 420e8, TRAIL_BPS));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, peak);
    }

    function test_Trailing_RoundLatestAtCreationCounts() public {
        // The weekend case: the order is placed after the last round, the next round gaps down.
        uint80 atCreation = _latestRound();
        vm.warp(block.timestamp + 10 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        _move(368e8); // more than 5 percent below 388

        _executeTrailing(id, _trail(TRAIL_BPS), SALT, atCreation);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_Trailing_RoundAtCreationTimestampCounts() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        // Same block as the creation.
        helper.moveTo(tslaPool, _sqrtPriceX96(400e8, true));
        _setPrice(tslaFeed, 400e8);
        uint80 sameBlock = _latestRound();
        _move(380e8);
        _executeTrailing(id, _trail(TRAIL_BPS), SALT, sameBlock);
    }

    function test_Trailing_WorksWithProxyStyleRoundIds() public {
        MockAggregator feed = new MockAggregator(8, "RHTSLA / USD");
        feed.setRoundBase(uint80(1) << 64);
        feed.setRevertOnUnknown(true);
        feed.set(int256(TSLA_PRICE), block.timestamp);
        _reconfigure(address(tsla), _marketInput(address(feed), address(tslaPool), true));

        uint80 atCreation;
        (atCreation,,,,) = feed.latestRoundData();
        assertEq(atCreation, (uint80(1) << 64) + 1);
        vm.warp(block.timestamp + 1 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);

        vm.warp(block.timestamp + 5 minutes);
        helper.moveTo(tslaPool, _sqrtPriceX96(368e8, true));
        feed.set(368e8, block.timestamp);
        _executeTrailing(id, _trail(TRAIL_BPS), SALT, atCreation);
    }

    function test_Trailing_BracketWithStopLossFloor() public {
        VeilstopEscrow.OrderParams memory sl = _params(SL, 350e8, SLIPPAGE_BPS);
        VeilstopEscrow.OrderParams memory ts = _trail(300);
        uint64 expiry = _expiry();
        bytes32 cA = escrow.computeCommitment(alice, address(tsla), 2e18, expiry, sl, keccak256("sl"));
        bytes32 cB = escrow.computeCommitment(alice, address(tsla), 2e18, expiry, ts, keccak256("ts"));
        vm.prank(alice);
        uint256 id = escrow.createBracket(address(tsla), 2e18, cA, cB, expiry);

        uint80 peak = _move(410e8);
        _move(397e8); // 3.2 percent below 410, above the 350 floor
        _executeTrailing(id, ts, keccak256("ts"), peak);

        _move(349e8);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.execute(id, sl, keccak256("sl"));
    }

    // ---------------------------------------------------------------------------------------------
    // Peak round proof
    // ---------------------------------------------------------------------------------------------

    function test_Trailing_RejectsRoundBeforeCreation() public {
        uint80 old = _move(500e8); // high price long before the order
        _move(388e8);
        vm.warp(block.timestamp + 10 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        _move(380e8);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, old));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, old);
    }

    function test_Trailing_LatestAtCreationCountsAtOnceButCannotMeetTheTrail() public {
        // No round after creation yet: the round counts (it is the price at creation), but the price
        // has not moved, so the trail is not met.
        uint80 atCreation = _latestRound();
        vm.warp(block.timestamp + 1 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, TSLA_PRICE, TSLA_PRICE, TRAIL_BPS)
        );
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, atCreation);
    }

    function test_Trailing_PeakFromAnEarlierPhaseCounts() public {
        // Closes I-01 of the 2026-11-30 review: a high printed before a Chainlink phase change still counts.
        MockAggregator feed = new MockAggregator(8, "RHTSLA / USD");
        feed.setRoundBase(uint80(1) << 64);
        feed.setRevertOnUnknown(true);
        feed.set(500e8, block.timestamp); // phase 1 round 1, before the order
        vm.warp(block.timestamp + 1 minutes);
        feed.set(int256(TSLA_PRICE), block.timestamp); // phase 1 round 2, latest at creation
        _reconfigure(address(tsla), _marketInput(address(feed), address(tslaPool), true));
        vm.warp(block.timestamp + 1 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        uint80 old = (uint80(1) << 64) + 1;

        vm.warp(block.timestamp + 5 minutes);
        helper.moveTo(tslaPool, _sqrtPriceX96(420e8, true));
        feed.set(420e8, block.timestamp); // phase 1 round 3, the high since creation
        uint80 high = (uint80(1) << 64) + 3;

        feed.setRoundBase(uint80(2) << 64); // the proxy moves to phase 2
        vm.warp(block.timestamp + 5 minutes);
        helper.moveTo(tslaPool, _sqrtPriceX96(399e8, true));
        feed.set(399e8, block.timestamp); // phase 2, exactly 5 percent below 420
        (uint80 latest,,,,) = feed.latestRoundData();
        assertEq(latest >> 64, 2, "phase 2");

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, old));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, old);

        _executeTrailing(id, _trail(TRAIL_BPS), SALT, high);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_Trailing_AfterAFeedSwapOnlyRoundsAfterCreationCount() public {
        MockAggregator feed2 = new MockAggregator(8, "RHTSLA / USD v2");
        feed2.set(500e8, block.timestamp); // round 1 of the new feed, before the order
        vm.warp(block.timestamp + 1 minutes);
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        assertEq(escrow.getOrder(id).startFeed, address(tslaFeed));
        feed2.set(int256(TSLA_PRICE), block.timestamp); // round 2, same second as the creation
        vm.warp(block.timestamp + 1 minutes);
        feed2.set(410e8, block.timestamp); // round 3, after creation

        _reconfigure(address(tsla), _marketInput(address(feed2), address(tslaPool), true));
        vm.warp(block.timestamp + 5 minutes);
        helper.moveTo(tslaPool, _sqrtPriceX96(389e8, true));
        feed2.set(389e8, block.timestamp); // 5.1 percent below 410

        // Round ids of the new feed say nothing about the order, so time decides, strictly after creation.
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, uint80(1)));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, uint80(2)));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, 2);

        _executeTrailing(id, _trail(TRAIL_BPS), SALT, 3);
        assertEq(uint8(escrow.getOrder(id).status), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_Trailing_RejectsUnknownRound() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        uint80 last = _move(360e8);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, last + 1));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, last + 1);

        tslaFeed.setRevertOnUnknown(true);
        vm.prank(agent);
        vm.expectRevert(bytes("No data present"));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, last + 1);
    }

    function test_Trailing_RejectsMaxRoundId() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        _move(360e8);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, type(uint80).max));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, type(uint80).max);
    }

    // ---------------------------------------------------------------------------------------------
    // Kinds and params
    // ---------------------------------------------------------------------------------------------

    function test_Trailing_KindsUseTheirOwnEntryPoint() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, TS));
        escrow.execute(id, _trail(TRAIL_BPS), SALT);

        VeilstopEscrow.OrderParams memory sl = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 slId = _create(alice, address(tsla), 1e18, sl, SALT);
        uint80 latest = _latestRound();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidKind.selector, SL));
        escrow.executeTrailing(slId, sl, SALT, latest);
    }

    function test_Trailing_RejectsBadParams() public {
        uint80 peak;
        VeilstopEscrow.OrderParams[3] memory bad = [_trail(0), _trail(10_000), _trail(TRAIL_BPS)];
        bad[2].triggerPrice = 1;
        uint256[3] memory ids;
        for (uint256 i; i < 3; ++i) {
            ids[i] = _create(alice, address(tsla), 1e18, bad[i], bytes32(i + 1));
        }
        peak = _move(420e8);
        _move(300e8);
        for (uint256 i; i < 3; ++i) {
            vm.prank(agent);
            vm.expectRevert(
                abi.encodeWithSelector(VeilstopEscrow.InvalidTrail.selector, bad[i].triggerPrice, bad[i].trailBps)
            );
            escrow.executeTrailing(ids[i], bad[i], bytes32(i + 1), peak);
        }
    }

    function test_StopLoss_RejectsNonZeroTrail() public {
        VeilstopEscrow.OrderParams memory sl = _params(SL, 390e8, SLIPPAGE_BPS);
        sl.trailBps = 1;
        uint256 id = _create(alice, address(tsla), 1e18, sl, SALT);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidTrail.selector, 390e8, 1));
        escrow.execute(id, sl, SALT);
    }

    function test_Trailing_RevertsForNonAgent() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        uint80 peak = _move(420e8);
        _move(390e8);
        vm.prank(alice);
        vm.expectRevert(VeilstopEscrow.NotAgent.selector);
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, peak);
    }

    function test_Trailing_RespectsStalenessAndPause() public {
        uint256 id = _create(alice, address(tsla), 1e18, _trail(TRAIL_BPS), SALT);
        uint80 peak = _move(420e8);
        uint80 last = _move(390e8);
        (,,, uint256 updatedAt,) = tslaFeed.getRoundData(last);
        vm.warp(block.timestamp + MAX_STALENESS + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.StalePrice.selector, updatedAt, MAX_STALENESS));
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, peak);

        _move(390e8);
        vm.prank(admin);
        escrow.pause();
        vm.prank(agent);
        vm.expectRevert();
        escrow.executeTrailing(id, _trail(TRAIL_BPS), SALT, peak);
    }

    // ---------------------------------------------------------------------------------------------
    // Fuzz: the onchain check equals a true trailing stop
    // ---------------------------------------------------------------------------------------------

    /// @dev Random price path, creation time and trail. For every round the harness accepts the round
    /// exactly when it counts, the trail check passes exactly on its price, and some round passes exactly
    /// when the true trailing stop fires, so the agent can never sell before a real trailing stop and can
    /// always sell once it would.
    function testFuzz_TrailCheckMatchesTrueTrailingStop(uint32[8] memory prices, uint8 createdIdx, uint16 trailBps)
        public
    {
        _fuzzPath(prices, createdIdx, trailBps);
        fzStartFeed = address(fzFeed);

        uint256 truePeak;
        bool anyPass;
        for (uint80 r = 1; r <= fzLast; ++r) {
            (bool counts, uint256 peak, bool passes) = _fuzzRound(r);
            if (!counts) continue;
            if (peak > truePeak) truePeak = peak;
            anyPass = anyPass || passes;
        }
        bool truePasses = fzCurrent * 10_000 <= truePeak * (10_000 - fzTrail);
        assertEq(anyPass, truePasses, "some round passes exactly when the true trailing stop fires");
    }

    /// @dev Same path after the market moved to another feed: rounds count only when published after the
    /// creation second, so a pass still implies the true trailing stop fires (never early).
    function testFuzz_TrailAfterFeedSwapNeverFiresEarly(uint32[8] memory prices, uint8 createdIdx, uint16 trailBps)
        public
    {
        _fuzzPath(prices, createdIdx, trailBps);
        fzStartFeed = address(0xFEED);

        uint256 truePeak;
        bool anyPass;
        for (uint80 r = 1; r <= fzLast; ++r) {
            (, int256 answer,,,) = fzFeed.getRoundData(r);
            // True peak since creation: the latest round at creation and every later round.
            if (r >= fzStartRound && uint256(answer) > truePeak) truePeak = uint256(answer);
            (bool counts,, bool passes) = _fuzzRound(r);
            if (counts) anyPass = anyPass || passes;
        }
        bool truePasses = fzCurrent * 10_000 <= truePeak * (10_000 - fzTrail);
        assertTrue(!anyPass || truePasses, "a pass implies the true trailing stop fires");
    }

    function _fuzzPath(uint32[8] memory prices, uint8 createdIdx, uint16 trailBps) internal {
        fzHarness = new TrailHarness(address(usdg));
        fzFeed = new MockAggregator(8, "fuzz");
        fzTrail = uint16(bound(trailBps, 1, 9_999));
        createdIdx = uint8(bound(createdIdx, 0, 7));

        for (uint256 i; i < 8; ++i) {
            vm.warp(block.timestamp + 10 minutes);
            fzFeed.set(int256(uint256(bound(prices[i], 1, type(uint32).max))), block.timestamp);
            // The order lands one second after round i + 1, before round i + 2.
            if (i == createdIdx) {
                fzCreatedAt = uint64(block.timestamp + 1);
                fzStartRound = uint80(i + 1);
            }
        }
        (uint80 last, int256 current,,,) = fzFeed.latestRoundData();
        fzLast = last;
        fzCurrent = uint256(current);
    }

    TrailHarness internal fzHarness;
    MockAggregator internal fzFeed;
    address internal fzStartFeed;
    uint80 internal fzStartRound;
    uint80 internal fzLast;
    uint64 internal fzCreatedAt;
    uint256 internal fzCurrent;
    uint16 internal fzTrail;

    /// @dev Checks one round against the harness and returns whether it counts, its price and whether
    /// the trail check passes on it.
    function _fuzzRound(uint80 r) internal returns (bool counts, uint256 peak, bool passes) {
        (, int256 answer,, uint256 updatedAt,) = fzFeed.getRoundData(r);
        counts = fzStartFeed == address(fzFeed) ? r >= fzStartRound : updatedAt > fzCreatedAt;
        if (!counts) {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.InvalidPeakRound.selector, r));
            fzHarness.peakPrice(address(fzFeed), fzStartFeed, fzStartRound, fzCreatedAt, r);
            return (false, 0, false);
        }
        peak = fzHarness.peakPrice(address(fzFeed), fzStartFeed, fzStartRound, fzCreatedAt, r);
        assertEq(peak, uint256(answer));
        VeilstopEscrow.OrderParams memory p =
            VeilstopEscrow.OrderParams({kind: TS, triggerPrice: 0, slippageBps: 0, trailBps: fzTrail});
        passes = fzCurrent * 10_000 <= peak * (10_000 - fzTrail);
        if (!passes) {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TrailNotMet.selector, fzCurrent, peak, fzTrail));
        }
        fzHarness.checkTrail(p, fzCurrent, peak);
    }
}
