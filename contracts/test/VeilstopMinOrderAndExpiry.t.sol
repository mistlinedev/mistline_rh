// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice The minimum order size per market side (audit F-01) and closeExpired, which lets anyone close
/// an expired order and pays its owner (audit F-03).
contract VeilstopMinOrderAndExpiryTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    uint8 internal constant BUY_LIMIT = 3;
    bytes32 internal constant SALT = keccak256("min-expiry-1");

    // The testnet caps from ops/scripts/deploy-testnet.ts.
    uint128 internal constant SELL_MIN = 1e16;
    uint128 internal constant SELL_MAX = 5e18;
    uint128 internal constant SELL_OPEN = 50e18;
    uint128 internal constant BUY_MIN = 5e6;
    uint128 internal constant BUY_MAX = 2_000e6;
    uint128 internal constant BUY_OPEN = 20_000e6;

    address internal stranger = makeAddr("stranger");

    function setUp() public override {
        super.setUp();
        usdg.mint(alice, 1_000_000e6);
        usdg.mint(bob, 1_000_000e6);
        vm.prank(alice);
        usdg.approve(address(escrow), type(uint256).max);
        vm.prank(bob);
        usdg.approve(address(escrow), type(uint256).max);
        _setCaps(_side(SELL_MAX, SELL_OPEN, SELL_MIN), _side(BUY_MAX, BUY_OPEN, BUY_MIN));
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _side(uint128 maxOrder, uint128 maxOpen, uint128 minOrder)
        internal
        pure
        returns (VeilstopEscrow.SideCaps memory)
    {
        return VeilstopEscrow.SideCaps({maxOrder: maxOrder, maxOpen: maxOpen, minOrder: minOrder});
    }

    function _setCaps(VeilstopEscrow.SideCaps memory sell, VeilstopEscrow.SideCaps memory buy) internal {
        vm.prank(admin);
        escrow.setCaps(address(tsla), sell, buy);
    }

    /// @dev A stop at 390 is met by the 388 feed price, so the order can execute at once.
    function _stopParams() internal pure returns (VeilstopEscrow.OrderParams memory) {
        return _params(SL, 390e8, SLIPPAGE_BPS);
    }

    /// @dev A dip buy at 390 is met by the 388 feed price.
    function _dipParams() internal pure returns (VeilstopEscrow.OrderParams memory) {
        return _params(BUY_LIMIT, 390e8, SLIPPAGE_BPS);
    }

    function _sellAs(address user, uint256 amount, uint64 expiry, bytes32 salt) internal returns (uint256 id) {
        bytes32 c = escrow.computeCommitment(user, address(tsla), amount, expiry, _stopParams(), salt);
        vm.prank(user);
        id = escrow.createOrder(address(tsla), amount, c, expiry);
    }

    function _sell(uint256 amount, uint64 expiry, bytes32 salt) internal returns (uint256) {
        return _sellAs(alice, amount, expiry, salt);
    }

    function _buy(uint256 amount, uint64 expiry, bytes32 salt) internal returns (uint256 id) {
        bytes32 c = escrow.computeCommitment(alice, address(tsla), amount, expiry, _dipParams(), salt);
        vm.prank(alice);
        id = escrow.createBuyOrder(address(tsla), amount, c, expiry);
    }

    function _expectTooSmall(uint256 amount, uint256 minOrder) internal {
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooSmall.selector, amount, minOrder));
    }

    // ---------------------------------------------------------------------------------------------
    // Minimum order size (F-01)
    // ---------------------------------------------------------------------------------------------

    function test_MinOrder_SellBelowMinReverts() public {
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), SELL_MIN - 1, expiry, _stopParams(), SALT);
        vm.prank(alice);
        _expectTooSmall(SELL_MIN - 1, SELL_MIN);
        escrow.createOrder(address(tsla), SELL_MIN - 1, c, expiry);
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(tsla.balanceOf(address(escrow)), 0);
    }

    function test_MinOrder_SellAtMinPasses() public {
        uint256 id = _sell(SELL_MIN, _expiry(), SALT);
        assertEq(escrow.getOrder(id).amount, SELL_MIN);
        assertEq(escrow.openSell(address(tsla)), SELL_MIN);
    }

    function test_MinOrder_BuyBelowMinRevertsAndAtMinPasses() public {
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), BUY_MIN - 1, expiry, _dipParams(), SALT);
        vm.prank(alice);
        _expectTooSmall(BUY_MIN - 1, BUY_MIN);
        escrow.createBuyOrder(address(tsla), BUY_MIN - 1, c, expiry);
        assertEq(escrow.openBuy(address(tsla)), 0);

        uint256 id = _buy(BUY_MIN, expiry, SALT);
        assertTrue(escrow.getOrder(id).buy);
        assertEq(escrow.openBuy(address(tsla)), BUY_MIN);
    }

    /// @dev Each side uses its own minimum in its own unit: 5 USDG in base units is dust as TSLA.
    function test_MinOrder_EachSideUsesItsOwnMinimum() public {
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), BUY_MIN, expiry, _stopParams(), SALT);
        vm.prank(alice);
        _expectTooSmall(BUY_MIN, SELL_MIN);
        escrow.createOrder(address(tsla), BUY_MIN, c, expiry);
        _buy(BUY_MIN, expiry, SALT);
        assertEq(escrow.openBuy(address(tsla)), BUY_MIN);
    }

    function test_MinOrder_BracketIsChecked() public {
        uint256 amount = SELL_MIN - 1;
        uint64 expiry = _expiry();
        bytes32 a = escrow.computeCommitment(alice, address(tsla), amount, expiry, _params(SL, 370e8, SLIPPAGE_BPS), keccak256("a"));
        bytes32 b = escrow.computeCommitment(alice, address(tsla), amount, expiry, _params(TP, 420e8, SLIPPAGE_BPS), keccak256("b"));
        vm.prank(alice);
        _expectTooSmall(amount, SELL_MIN);
        escrow.createBracket(address(tsla), amount, a, b, expiry);
    }

    function test_MinOrder_ZeroKeepsTheOldRules() public {
        _setCaps(_side(SELL_MAX, SELL_OPEN, 0), _side(BUY_MAX, BUY_OPEN, 0));
        uint256 id = _sell(1, _expiry(), SALT);
        assertEq(escrow.getOrder(id).amount, 1);

        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), 0, expiry, _stopParams(), keccak256("zero"));
        vm.prank(alice);
        vm.expectRevert(VeilstopEscrow.InvalidAmount.selector);
        escrow.createOrder(address(tsla), 0, c, expiry);
    }

    /// @dev A closed side may keep a minimum. Every order then gets OrderTooLarge against zero, because
    /// the per-order maximum is checked first.
    function test_MinOrder_ClosedSideStillSaysTooLarge() public {
        _setCaps(_side(0, 0, SELL_MIN), _side(BUY_MAX, BUY_OPEN, BUY_MIN));
        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), 1, expiry, _stopParams(), SALT);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, 1, 0));
        escrow.createOrder(address(tsla), 1, c, expiry);
        assertEq(escrow.getCaps(address(tsla)).sell.minOrder, SELL_MIN);
    }

    function test_MinOrder_RaisingItNeverBlocksCancelCloseOrExecution() public {
        uint64 expiry = _expiry();
        uint256 filled = _sell(SELL_MIN, expiry, keccak256("fill"));
        uint256 cancelled = _sell(SELL_MIN, expiry, keccak256("cancel"));
        uint256 closed = _sell(SELL_MIN, uint64(block.timestamp + 1 days), keccak256("close"));
        _setCaps(_side(SELL_MAX, SELL_OPEN, SELL_MAX), _side(BUY_MAX, BUY_OPEN, BUY_MAX));

        _execute(filled, _stopParams(), keccak256("fill"));
        vm.prank(alice);
        escrow.cancelOrder(cancelled);
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(stranger);
        escrow.closeExpired(closed);
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(tsla.balanceOf(address(escrow)), 0);
    }

    function test_SetCaps_MinAboveMaxRevertsOnAnOpenSide() public {
        vm.startPrank(admin);
        vm.expectRevert(VeilstopEscrow.InvalidCaps.selector);
        escrow.setCaps(address(tsla), _side(5, 10, 6), _side(BUY_MAX, BUY_OPEN, BUY_MIN));
        vm.expectRevert(VeilstopEscrow.InvalidCaps.selector);
        escrow.setCaps(address(tsla), _side(SELL_MAX, SELL_OPEN, SELL_MIN), _side(5, 10, 6));
        // The older rule still holds: maxOrder above maxOpen.
        vm.expectRevert(VeilstopEscrow.InvalidCaps.selector);
        escrow.setCaps(address(tsla), _side(11, 10, 0), _side(BUY_MAX, BUY_OPEN, BUY_MIN));
        vm.stopPrank();

        // Failed calls left the caps from setUp in place.
        VeilstopEscrow.MarketCaps memory caps = escrow.getCaps(address(tsla));
        assertEq(caps.sell.minOrder, SELL_MIN);
        assertEq(caps.buy.minOrder, BUY_MIN);

        // minOrder equal to maxOrder is allowed, and a closed side may carry any minOrder.
        _setCaps(_side(5, 10, 5), _side(0, 0, 7));
        caps = escrow.getCaps(address(tsla));
        assertEq(caps.sell.minOrder, 5);
        assertEq(caps.buy.minOrder, 7);
    }

    function test_SetCaps_EmitsAndStoresMinOrder() public {
        VeilstopEscrow.SideCaps memory sell = _side(3e18, 9e18, 2e16);
        VeilstopEscrow.SideCaps memory buy = _side(900e6, 9_000e6, 10e6);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.CapsUpdated(address(tsla), sell, buy);
        _setCaps(sell, buy);

        VeilstopEscrow.MarketCaps memory caps = escrow.getCaps(address(tsla));
        assertEq(caps.sell.maxOrder, 3e18);
        assertEq(caps.sell.maxOpen, 9e18);
        assertEq(caps.sell.minOrder, 2e16);
        assertEq(caps.buy.maxOrder, 900e6);
        assertEq(caps.buy.maxOpen, 9_000e6);
        assertEq(caps.buy.minOrder, 10e6);
    }

    /// @dev An order goes in exactly when minOrder <= amount <= maxOrder (with room under maxOpen).
    function testFuzz_MinOrder_AcceptsExactlyTheRange(uint256 amount, uint128 minOrder, uint128 maxOrder, bool buy)
        public
    {
        maxOrder = uint128(bound(maxOrder, 1, 100e18));
        minOrder = uint128(bound(minOrder, 0, maxOrder));
        amount = bound(amount, 1, 200e18);
        VeilstopEscrow.SideCaps memory side = _side(maxOrder, type(uint128).max, minOrder);
        VeilstopEscrow.SideCaps memory other = _side(1, 1, 0);
        _setCaps(buy ? other : side, buy ? side : other);
        if (buy) usdg.mint(alice, amount);

        uint64 expiry = _expiry();
        VeilstopEscrow.OrderParams memory p = buy ? _dipParams() : _stopParams();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), amount, expiry, p, SALT);
        bool accepted = amount >= minOrder && amount <= maxOrder;
        vm.prank(alice);
        if (amount > maxOrder) {
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, amount, maxOrder));
        } else if (amount < minOrder) {
            _expectTooSmall(amount, minOrder);
        }
        if (buy) escrow.createBuyOrder(address(tsla), amount, c, expiry);
        else escrow.createOrder(address(tsla), amount, c, expiry);
        assertEq(buy ? escrow.openBuy(address(tsla)) : escrow.openSell(address(tsla)), accepted ? amount : 0);
    }

    // ---------------------------------------------------------------------------------------------
    // closeExpired (F-03)
    // ---------------------------------------------------------------------------------------------

    function test_CloseExpired_StrangerPaysTheOwnerAndFreesTheCap() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _sell(2e18, expiry, SALT);
        uint256 aliceBefore = tsla.balanceOf(alice);
        assertEq(escrow.openSell(address(tsla)), 2e18);

        vm.warp(uint256(expiry) + 1);
        assertTrue(escrow.isExpired(id));
        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.OrderCancelled(id, alice, 2e18);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.ExpiredOrderClosed(id, stranger);
        vm.prank(stranger);
        escrow.closeExpired(id);

        assertEq(tsla.balanceOf(alice) - aliceBefore, 2e18, "the owner is paid");
        assertEq(tsla.balanceOf(stranger), 0, "the caller is not paid");
        assertEq(tsla.balanceOf(address(escrow)), 0);
        assertEq(escrow.openSell(address(tsla)), 0, "the cap is free");
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Cancelled));
        assertFalse(escrow.isExpired(id));
    }

    function test_CloseExpired_FreesRoomForAnotherUser() public {
        // The whole sell cap is one order of bob's that expires in one second.
        _setCaps(_side(SELL_MAX, SELL_MAX, SELL_MIN), _side(BUY_MAX, BUY_OPEN, BUY_MIN));
        uint64 shortExpiry = uint64(block.timestamp + 1);
        uint256 parked = _sellAs(bob, SELL_MAX, shortExpiry, keccak256("parked"));
        uint256 bobBefore = tsla.balanceOf(bob);

        uint64 expiry = _expiry();
        bytes32 c = escrow.computeCommitment(alice, address(tsla), SELL_MIN, expiry, _stopParams(), SALT);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.CapReached.selector, uint256(SELL_MAX) + SELL_MIN, SELL_MAX));
        escrow.createOrder(address(tsla), SELL_MIN, c, expiry);

        vm.warp(uint256(shortExpiry) + 1);
        vm.prank(alice);
        escrow.closeExpired(parked);
        assertEq(tsla.balanceOf(bob) - bobBefore, SELL_MAX, "bob, the owner, gets his tokens");

        uint256 id = _sell(SELL_MIN, _expiry(), SALT);
        assertEq(escrow.getOrder(id).owner, alice);
        assertEq(escrow.openSell(address(tsla)), SELL_MIN);
    }

    function test_CloseExpired_BuyOrderReturnsUsdgToTheOwner() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _buy(500e6, expiry, SALT);
        uint256 aliceBefore = usdg.balanceOf(alice);
        assertEq(escrow.openBuy(address(tsla)), 500e6);

        vm.warp(uint256(expiry) + 1);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.OrderCancelled(id, alice, 500e6);
        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.ExpiredOrderClosed(id, stranger);
        vm.prank(stranger);
        escrow.closeExpired(id);

        assertEq(usdg.balanceOf(alice) - aliceBefore, 500e6);
        assertEq(usdg.balanceOf(stranger), 0);
        assertEq(usdg.balanceOf(address(escrow)), 0);
        assertEq(escrow.openBuy(address(tsla)), 0);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Cancelled));
    }

    /// @dev Before and at the expiry second the order can still execute, so it cannot be closed.
    function test_CloseExpired_RevertsBeforeAndAtExpiry() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _sell(1e18, expiry, SALT);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotExpired.selector, expiry));
        escrow.closeExpired(id);

        vm.warp(expiry);
        assertFalse(escrow.isExpired(id));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotExpired.selector, expiry));
        escrow.closeExpired(id);

        _setPrice(tslaFeed, TSLA_PRICE);
        _execute(id, _stopParams(), SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
    }

    /// @dev One second after expiry the order can only be closed.
    function test_CloseExpired_OneSecondAfterExpiryOnlyCloses() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _sell(1e18, expiry, SALT);
        vm.warp(uint256(expiry) + 1);
        _setPrice(tslaFeed, TSLA_PRICE);
        VeilstopEscrow.OrderParams memory p = _stopParams();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderExpired.selector, expiry));
        escrow.execute(id, p, SALT);
        vm.prank(stranger);
        escrow.closeExpired(id);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Cancelled));
    }

    /// @dev At any second exactly one of execute (trigger met, feed fresh) and closeExpired succeeds.
    /// Half the runs land within three seconds of the expiry, where an off-by-one would show.
    function testFuzz_CloseExpired_ExactlyOneOfExecuteOrClose(uint256 at) public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _sell(1e18, expiry, SALT);
        uint256 t = at % 2 == 0
            ? uint256(expiry) - 3 + (at >> 1) % 7
            : bound(at, block.timestamp, uint256(expiry) + 3 days);
        vm.warp(t);
        _setPrice(tslaFeed, TSLA_PRICE);
        VeilstopEscrow.OrderParams memory p = _stopParams();

        uint256 snapshot = vm.snapshotState();
        vm.prank(agent);
        (bool executed,) = address(escrow).call(abi.encodeCall(VeilstopEscrow.execute, (id, p, SALT)));
        vm.revertToState(snapshot);
        vm.prank(stranger);
        (bool closed,) = address(escrow).call(abi.encodeCall(VeilstopEscrow.closeExpired, (id)));

        assertTrue(executed != closed, "exactly one path is open");
        assertEq(closed, t > expiry);
    }

    function test_CloseExpired_RevertsOnAnOrderThatIsNotOpen() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 cancelled = _sell(1e18, expiry, keccak256("c"));
        uint256 executed = _sell(1e18, expiry, keccak256("e"));
        vm.prank(alice);
        escrow.cancelOrder(cancelled);
        _execute(executed, _stopParams(), keccak256("e"));
        vm.warp(uint256(expiry) + 1);

        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.closeExpired(cancelled);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Executed));
        escrow.closeExpired(executed);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.None));
        escrow.closeExpired(999);
        vm.stopPrank();
    }

    function test_CloseExpired_CannotBeCalledTwice() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 id = _sell(1e18, expiry, SALT);
        _sell(1e18, _expiry(), keccak256("other"));
        vm.warp(uint256(expiry) + 1);
        vm.prank(stranger);
        escrow.closeExpired(id);
        uint256 aliceAfter = tsla.balanceOf(alice);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.closeExpired(id);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.cancelOrder(id);

        assertEq(tsla.balanceOf(alice), aliceAfter);
        assertEq(tsla.balanceOf(address(escrow)), 1e18, "the other order stays escrowed");
        assertEq(escrow.openSell(address(tsla)), 1e18);
    }

    function test_CloseExpired_WorksWhilePausedDisabledAndCapsClosed() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        uint256 s = _sell(1e18, expiry, keccak256("s"));
        uint256 b = _buy(100e6, expiry, keccak256("b"));
        vm.startPrank(admin);
        VeilstopEscrow.SideCaps memory zero;
        escrow.setCaps(address(tsla), zero, zero);
        escrow.disableMarket(address(tsla));
        escrow.pause();
        vm.stopPrank();
        uint256 tslaBefore = tsla.balanceOf(alice);
        uint256 usdgBefore = usdg.balanceOf(alice);

        vm.warp(uint256(expiry) + 1);
        vm.startPrank(stranger);
        escrow.closeExpired(s);
        escrow.closeExpired(b);
        vm.stopPrank();

        assertTrue(escrow.paused());
        assertEq(tsla.balanceOf(alice) - tslaBefore, 1e18);
        assertEq(usdg.balanceOf(alice) - usdgBefore, 100e6);
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(escrow.openBuy(address(tsla)), 0);
    }

    function test_CloseExpired_ClosesBothLegsOfABracket() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        VeilstopEscrow.OrderParams memory sl = _params(SL, 390e8, SLIPPAGE_BPS);
        VeilstopEscrow.OrderParams memory tp = _params(TP, 380e8, SLIPPAGE_BPS);
        bytes32 a = escrow.computeCommitment(alice, address(tsla), 1e18, expiry, sl, keccak256("a"));
        bytes32 b = escrow.computeCommitment(alice, address(tsla), 1e18, expiry, tp, keccak256("b"));
        vm.prank(alice);
        uint256 id = escrow.createBracket(address(tsla), 1e18, a, b, expiry);

        vm.warp(uint256(expiry) + 1);
        vm.prank(stranger);
        escrow.closeExpired(id);
        assertEq(escrow.openSell(address(tsla)), 0);

        _setPrice(tslaFeed, TSLA_PRICE);
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.execute(id, sl, keccak256("a"));
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotOpen.selector, VeilstopEscrow.Status.Cancelled));
        escrow.execute(id, tp, keccak256("b"));
        vm.stopPrank();
    }

    function test_CloseExpired_CannotReenter() public {
        uint64 expiry = uint64(block.timestamp + 1 days);
        VeilstopEscrow.OrderParams memory p = _stopParams();
        bytes32 c1 = escrow.computeCommitment(alice, address(evil), 1e18, expiry, p, keccak256("1"));
        bytes32 c2 = escrow.computeCommitment(alice, address(evil), 1e18, expiry, p, keccak256("2"));
        vm.startPrank(alice);
        uint256 first = escrow.createOrder(address(evil), 1e18, c1, expiry);
        uint256 second = escrow.createOrder(address(evil), 1e18, c2, expiry);
        vm.stopPrank();

        vm.warp(uint256(expiry) + 1);
        evil.arm(address(escrow), abi.encodeCall(VeilstopEscrow.closeExpired, (second)));
        vm.prank(stranger);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        escrow.closeExpired(first);
        assertEq(evil.balanceOf(address(escrow)), 2e18);
        assertEq(escrow.openSell(address(evil)), 2e18);
    }

    // ---------------------------------------------------------------------------------------------
    // Invariant over random sequences
    // ---------------------------------------------------------------------------------------------

    /// @dev Random sell and buy creates at the caps' bounds, owner cancels, time jumps and closes of
    /// expired orders by a stranger. After every step each side's open total equals the sum of its open
    /// orders and the escrow's balance of that asset, stays under the cap, every closed order has paid its
    /// owner and the stranger holds nothing.
    function testFuzz_OpenTotalsMatchOpenOrdersWithCloseExpired(uint256 seed) public {
        uint256[] memory ids = new uint256[](16);
        uint256 n;
        uint256 tslaStart = tsla.balanceOf(alice);
        uint256 usdgStart = usdg.balanceOf(alice);
        for (uint256 i; i < 32; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 action = r % 5;
            if (action <= 1 || n == 0) {
                if (n == ids.length) continue;
                uint64 expiry = uint64(block.timestamp + 1 + (r >> 16) % 10 days);
                bytes32 salt = keccak256(abi.encode(seed, i, "salt"));
                if (action == 1) {
                    uint256 amount = BUY_MIN + (r >> 64) % (BUY_MAX - BUY_MIN + 1);
                    if (escrow.openBuy(address(tsla)) + amount > BUY_OPEN) continue;
                    ids[n++] = _buy(amount, expiry, salt);
                } else {
                    uint256 amount = SELL_MIN + (r >> 64) % (SELL_MAX - SELL_MIN + 1);
                    if (escrow.openSell(address(tsla)) + amount > SELL_OPEN) continue;
                    ids[n++] = _sell(amount, expiry, salt);
                }
            } else if (action == 2) {
                vm.warp(block.timestamp + (r >> 8) % 5 days);
            } else {
                uint256 id = ids[(r >> 8) % n];
                VeilstopEscrow.Order memory o = escrow.getOrder(id);
                if (o.status == VeilstopEscrow.Status.Open) {
                    if (action == 3) {
                        vm.prank(alice);
                        escrow.cancelOrder(id);
                    } else if (block.timestamp > o.expiry) {
                        vm.prank(stranger);
                        escrow.closeExpired(id);
                    } else {
                        vm.prank(stranger);
                        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotExpired.selector, o.expiry));
                        escrow.closeExpired(id);
                    }
                }
            }
            _checkTotals(ids, n, tslaStart, usdgStart);
        }
    }

    function _checkTotals(uint256[] memory ids, uint256 n, uint256 tslaStart, uint256 usdgStart) internal view {
        uint256 sellSum;
        uint256 buySum;
        for (uint256 j; j < n; j++) {
            VeilstopEscrow.Order memory o = escrow.getOrder(ids[j]);
            if (o.status != VeilstopEscrow.Status.Open) continue;
            if (o.buy) buySum += o.amount;
            else sellSum += o.amount;
        }
        assertEq(escrow.openSell(address(tsla)), sellSum);
        assertEq(escrow.openBuy(address(tsla)), buySum);
        assertEq(tsla.balanceOf(address(escrow)), sellSum);
        assertEq(usdg.balanceOf(address(escrow)), buySum);
        assertEq(tsla.balanceOf(alice) + sellSum, tslaStart, "every closed sell order paid its owner");
        assertEq(usdg.balanceOf(alice) + buySum, usdgStart, "every closed buy order paid its owner");
        assertEq(tsla.balanceOf(stranger) + usdg.balanceOf(stranger), 0);
        assertLe(sellSum, SELL_OPEN);
        assertLe(buySum, BUY_OPEN);
    }
}
