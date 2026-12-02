// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {MockAggregator, MockStockToken} from "./mocks/Mocks.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Escrow v6 admin timelock: a change to an existing market or to the agent waits changeDelay,
/// can be cancelled, and lapses after CHANGE_GRACE_PERIOD. Also the per-order slippage limit and the
/// creation anchor that came with v6.
contract VeilstopTimelockTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    bytes32 internal constant SALT = keccak256("timelock");

    function _evilFeed(uint256 price) internal returns (MockAggregator feed) {
        feed = new MockAggregator(8, "EVIL TSLA / USD");
        feed.set(int256(price), block.timestamp);
    }

    // ---------------------------------------------------------------------------------------------
    // Delay
    // ---------------------------------------------------------------------------------------------

    function test_Delay_IsSetOnceAndBounded() public {
        assertEq(escrow.changeDelay(), CHANGE_DELAY);
        uint256 maxDelay = escrow.MAX_CHANGE_DELAY();
        vm.expectRevert(VeilstopEscrow.InvalidDelay.selector);
        new VeilstopEscrow(admin, address(usdg), agent, maxDelay + 1);
        VeilstopEscrow longest = new VeilstopEscrow(admin, address(usdg), agent, maxDelay);
        assertEq(longest.changeDelay(), maxDelay);
    }

    // ---------------------------------------------------------------------------------------------
    // Markets
    // ---------------------------------------------------------------------------------------------

    function test_SetMarket_RefusesAnExistingMarket() public {
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketAlreadySet.selector, address(tsla)));
        escrow.setMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
    }

    function test_QueueMarket_RefusesATokenWithNoMarket() public {
        MockStockToken amd = new MockStockToken("AMD", "AMD");
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(amd)));
        escrow.queueMarket(address(amd), _marketInput(address(tslaFeed), address(tslaPool), true));
    }

    function test_QueueMarket_AppliesOnlyAfterTheDelay() public {
        MockAggregator feed2 = _evilFeed(TSLA_PRICE);
        VeilstopEscrow.MarketInput memory input = _marketInput(address(feed2), address(tslaPool), true);
        uint64 readyAt = uint64(block.timestamp + CHANGE_DELAY);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit VeilstopEscrow.MarketChangeQueued(address(tsla), input, readyAt);
        vm.prank(admin);
        escrow.queueMarket(address(tsla), input);

        VeilstopEscrow.PendingMarket memory pending = escrow.getPendingMarket(address(tsla));
        assertEq(pending.readyAt, readyAt);
        assertEq(pending.input.feed, address(feed2));
        assertEq(escrow.getMarket(address(tsla)).feed, address(tslaFeed), "nothing changes while queued");

        vm.warp(readyAt - 1);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeNotReady.selector, readyAt));
        escrow.applyMarket(address(tsla));

        vm.warp(readyAt);
        vm.prank(admin);
        escrow.applyMarket(address(tsla));
        assertEq(escrow.getMarket(address(tsla)).feed, address(feed2));
        assertEq(escrow.getPendingMarket(address(tsla)).readyAt, 0, "pending cleared");

        vm.prank(admin);
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.applyMarket(address(tsla));
    }

    function test_QueueMarket_LapsesAfterTheGracePeriod() public {
        VeilstopEscrow.MarketInput memory input = _marketInput(address(_evilFeed(TSLA_PRICE)), address(tslaPool), true);
        uint256 grace = escrow.CHANGE_GRACE_PERIOD();
        vm.prank(admin);
        escrow.queueMarket(address(tsla), input);
        uint256 lapsedAt = block.timestamp + CHANGE_DELAY + grace;
        vm.warp(lapsedAt + 1);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeLapsed.selector, lapsedAt));
        escrow.applyMarket(address(tsla));

        // Queued again, the last second of the grace period still applies.
        vm.prank(admin);
        escrow.queueMarket(address(tsla), input);
        vm.warp(block.timestamp + CHANGE_DELAY + grace);
        vm.prank(admin);
        escrow.applyMarket(address(tsla));
        assertEq(escrow.getMarket(address(tsla)).feed, input.feed);
    }

    function test_QueueMarket_QueueingAgainRestartsTheWait() public {
        VeilstopEscrow.MarketInput memory input = _marketInput(address(_evilFeed(TSLA_PRICE)), address(tslaPool), true);
        vm.prank(admin);
        escrow.queueMarket(address(tsla), input);
        vm.warp(block.timestamp + CHANGE_DELAY - 1);
        vm.prank(admin);
        escrow.queueMarket(address(tsla), input);
        uint64 readyAt = uint64(block.timestamp + CHANGE_DELAY);
        vm.warp(block.timestamp + 1);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeNotReady.selector, readyAt));
        escrow.applyMarket(address(tsla));
    }

    function test_CancelMarketChange_DropsIt() public {
        vm.startPrank(admin);
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.cancelMarketChange(address(tsla));

        escrow.queueMarket(address(tsla), _marketInput(address(_evilFeed(1e8)), address(tslaPool), true));
        vm.expectEmit(true, false, false, false, address(escrow));
        emit VeilstopEscrow.MarketChangeCancelled(address(tsla));
        escrow.cancelMarketChange(address(tsla));
        assertEq(escrow.getPendingMarket(address(tsla)).readyAt, 0);

        vm.warp(block.timestamp + CHANGE_DELAY);
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.applyMarket(address(tsla));
        vm.stopPrank();
        assertEq(escrow.getMarket(address(tsla)).feed, address(tslaFeed));
    }

    function test_QueuedFeedHasNoEffectUntilApplied_SoOwnersCanCancel() public {
        // The owner queues a feed that would cross alice's stop. Until it applies, fills read the real
        // feed, and alice can take her tokens out during the wait.
        VeilstopEscrow.OrderParams memory p = _params(SL, 300e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        MockAggregator fakeFeed = _evilFeed(250e8);
        vm.prank(admin);
        escrow.queueMarket(address(tsla), _marketInput(address(fakeFeed), address(tslaPool), true));

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.TriggerNotMet.selector, TSLA_PRICE, 300e8));
        escrow.execute(id, p, SALT);

        vm.warp(block.timestamp + CHANGE_DELAY - 1);
        uint256 before = tsla.balanceOf(alice);
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(tsla.balanceOf(alice), before + 1e18);
    }

    function test_DisabledMarket_ReturnsOnlyThroughTheQueue() public {
        vm.startPrank(admin);
        escrow.disableMarket(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketAlreadySet.selector, address(tsla)));
        escrow.setMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.stopPrank();

        _reconfigure(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        assertTrue(escrow.getMarket(address(tsla)).enabled);
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        _execute(id, p, SALT);
    }

    // ---------------------------------------------------------------------------------------------
    // Agent
    // ---------------------------------------------------------------------------------------------

    function test_QueueAgent_AppliesOnlyAfterTheDelay() public {
        address newAgent = makeAddr("newAgent");
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);
        uint64 readyAt = uint64(block.timestamp + CHANGE_DELAY);

        vm.expectEmit(true, false, false, true, address(escrow));
        emit VeilstopEscrow.AgentChangeQueued(newAgent, readyAt);
        vm.prank(admin);
        escrow.queueAgent(newAgent);
        VeilstopEscrow.PendingAgent memory pending = escrow.getPendingAgent();
        assertEq(pending.agent, newAgent);
        assertEq(pending.readyAt, readyAt);

        vm.prank(newAgent);
        vm.expectRevert(VeilstopEscrow.NotAgent.selector);
        escrow.execute(id, p, SALT);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeNotReady.selector, readyAt));
        escrow.applyAgent();

        vm.warp(readyAt);
        _setPrice(tslaFeed, TSLA_PRICE);
        vm.expectEmit(true, true, false, false, address(escrow));
        emit VeilstopEscrow.AgentUpdated(agent, newAgent);
        vm.prank(admin);
        escrow.applyAgent();
        assertEq(escrow.agent(), newAgent);
        assertEq(escrow.getPendingAgent().readyAt, 0);

        vm.prank(agent);
        vm.expectRevert(VeilstopEscrow.NotAgent.selector);
        escrow.execute(id, p, SALT);
        vm.prank(newAgent);
        escrow.execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
    }

    function test_AgentChange_CancelAndLapse() public {
        address newAgent = makeAddr("newAgent");
        vm.startPrank(admin);
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.cancelAgentChange();
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.applyAgent();

        escrow.queueAgent(newAgent);
        vm.expectEmit(true, false, false, false, address(escrow));
        emit VeilstopEscrow.AgentChangeCancelled(newAgent);
        escrow.cancelAgentChange();
        vm.warp(block.timestamp + CHANGE_DELAY);
        vm.expectRevert(VeilstopEscrow.NoPendingChange.selector);
        escrow.applyAgent();

        escrow.queueAgent(newAgent);
        uint256 lapsedAt = block.timestamp + CHANGE_DELAY + escrow.CHANGE_GRACE_PERIOD();
        vm.warp(lapsedAt + 1);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.ChangeLapsed.selector, lapsedAt));
        escrow.applyAgent();
        vm.stopPrank();
        assertEq(escrow.agent(), agent);
    }

    // ---------------------------------------------------------------------------------------------
    // Per-order slippage limit and creation anchor
    // ---------------------------------------------------------------------------------------------

    function test_Slippage_ALoweredLimitDoesNotStrandOpenOrders() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, 400);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);

        VeilstopEscrow.MarketInput memory tight = _marketInput(address(tslaFeed), address(tslaPool), true);
        tight.maxSlippageBps = 100;
        _reconfigure(address(tsla), tight);

        _execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed), "filled under its own limit");

        uint256 late = _create(alice, address(tsla), 1e18, p, keccak256("late"));
        assertEq(escrow.getOrder(late).maxSlippageBps, 100);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.SlippageTooHigh.selector, uint16(400), uint16(100)));
        escrow.execute(late, p, keccak256("late"));
    }

    function test_Slippage_ARaisedLimitDoesNotLoosenOpenOrders() public {
        VeilstopEscrow.MarketInput memory tight = _marketInput(address(tslaFeed), address(tslaPool), true);
        tight.maxSlippageBps = 100;
        _reconfigure(address(tsla), tight);
        VeilstopEscrow.OrderParams memory p = _params(SL, 390e8, 300);
        uint256 id = _create(alice, address(tsla), 1e18, p, SALT);

        _reconfigure(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.SlippageTooHigh.selector, uint16(300), uint16(100)));
        escrow.execute(id, p, SALT);
    }

    function test_Create_RefusesAFeedWithNoRound() public {
        MockStockToken amd = new MockStockToken("AMD", "AMD");
        MockAggregator empty = new MockAggregator(8, "AMD / USD");
        address pool = address(_pool(address(amd), TSLA_PRICE));
        vm.startPrank(admin);
        escrow.setMarket(address(amd), _marketInput(address(empty), pool, true));
        _openCaps(address(amd));
        vm.stopPrank();
        amd.mint(alice, 1e18);
        vm.startPrank(alice);
        amd.approve(address(escrow), 1e18);
        vm.expectRevert(VeilstopEscrow.InvalidPrice.selector);
        escrow.createOrder(address(amd), 1e18, SALT, _expiry());
        vm.stopPrank();
    }
}
