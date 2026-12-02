// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "./VeilstopEscrowBase.t.sol";

/// @notice Exposure caps: per-order and total limits per market side, closed until the owner opens them.
contract VeilstopCapsTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    uint8 internal constant BUY_LIMIT = 3;
    bytes32 internal constant SALT = keccak256("caps-1");

    function setUp() public override {
        super.setUp();
        usdg.mint(alice, 1_000_000e6);
        vm.prank(alice);
        usdg.approve(address(escrow), type(uint256).max);
        // TSLA: at most 2 tokens per sell order and 5 open, at most 500 USDG per buy order and 1,000 open.
        _caps(address(tsla), 2e18, 5e18, 500e6, 1_000e6);
    }

    function _caps(address token, uint128 sellOrder, uint128 sellOpen, uint128 buyOrder, uint128 buyOpen) internal {
        vm.prank(admin);
        escrow.setCaps(
            token,
            VeilstopEscrow.SideCaps({maxOrder: sellOrder, maxOpen: sellOpen, minOrder: 0}),
            VeilstopEscrow.SideCaps({maxOrder: buyOrder, maxOpen: buyOpen, minOrder: 0})
        );
    }

    function _commit(address user, uint256 amount, uint8 kind, uint256 trigger, bytes32 salt) internal view returns (bytes32) {
        return escrow.computeCommitment(user, address(tsla), amount, _expiry(), _params(kind, trigger, SLIPPAGE_BPS), salt);
    }

    function _createBuy(uint256 usdgAmount, bytes32 salt) internal returns (uint256 id) {
        bytes32 c = _commit(alice, usdgAmount, BUY_LIMIT, 380e8, salt);
        uint64 expiry = _expiry();
        vm.prank(alice);
        id = escrow.createBuyOrder(address(tsla), usdgAmount, c, expiry);
    }

    function _stop(uint256 amount, bytes32 salt) internal returns (uint256) {
        return _create(alice, address(tsla), amount, _params(SL, 386e8, SLIPPAGE_BPS), salt);
    }

    function test_Caps_NewMarketIsClosedUntilTheOwnerSetsCaps() public {
        VeilstopEscrow fresh = new VeilstopEscrow(admin, address(usdg), agent, CHANGE_DELAY);
        vm.prank(admin);
        fresh.setMarket(address(tsla), _marketInput(address(tslaFeed), address(tslaPool), true));
        vm.startPrank(alice);
        tsla.approve(address(fresh), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, 1, 0));
        fresh.createOrder(address(tsla), 1, SALT, _expiry());
        vm.stopPrank();
    }

    function test_Caps_PerOrderLimitIsInclusive() public {
        uint256 id = _stop(2e18, SALT);
        assertEq(escrow.getOrder(id).amount, 2e18);
        bytes32 c = _commit(alice, 2e18 + 1, SL, 386e8, SALT);
        uint64 expiry = _expiry();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, 2e18 + 1, 2e18));
        escrow.createOrder(address(tsla), 2e18 + 1, c, expiry);
    }

    function test_Caps_TotalLimitCountsOpenOrdersAndCancelFreesRoom() public {
        uint256 a = _stop(2e18, keccak256("a"));
        _stop(2e18, keccak256("b"));
        assertEq(escrow.openSell(address(tsla)), 4e18);

        bytes32 c = _commit(alice, 2e18, SL, 386e8, keccak256("c"));
        uint64 expiry = _expiry();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.CapReached.selector, 6e18, 5e18));
        escrow.createOrder(address(tsla), 2e18, c, expiry);

        _stop(1e18, keccak256("d"));
        assertEq(escrow.openSell(address(tsla)), 5e18, "exactly at the cap is allowed");

        vm.prank(alice);
        escrow.cancelOrder(a);
        assertEq(escrow.openSell(address(tsla)), 3e18);
        _stop(2e18, keccak256("e"));
        assertEq(escrow.openSell(address(tsla)), 5e18);
    }

    function test_Caps_ExecutionFreesRoom() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 386e8, SLIPPAGE_BPS);
        uint256 id = _create(alice, address(tsla), 2e18, p, SALT);
        _setPrice(tslaFeed, 385e8);
        _execute(id, p, SALT);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
        assertEq(escrow.openSell(address(tsla)), 0);
    }

    function test_Caps_BuyAndSellSidesAreCountedApart() public {
        _createBuy(500e6, keccak256("b1"));
        _createBuy(500e6, keccak256("b2"));
        assertEq(escrow.openBuy(address(tsla)), 1_000e6);
        assertEq(escrow.openSell(address(tsla)), 0);

        bytes32 c = _commit(alice, 1, BUY_LIMIT, 380e8, keccak256("b3"));
        uint64 expiry = _expiry();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.CapReached.selector, 1_000e6 + 1, 1_000e6));
        escrow.createBuyOrder(address(tsla), 1, c, expiry);

        c = _commit(alice, 501e6, BUY_LIMIT, 380e8, keccak256("b4"));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, 501e6, 500e6));
        escrow.createBuyOrder(address(tsla), 501e6, c, expiry);

        _stop(2e18, SALT);
        assertEq(escrow.openSell(address(tsla)), 2e18, "a full buy side does not block sells");
    }

    function test_Caps_BracketCountsItsDepositOnce() public {
        bytes32 a = _commit(alice, 2e18, SL, 370e8, keccak256("sl"));
        bytes32 b = _commit(alice, 2e18, TP, 420e8, keccak256("tp"));
        uint64 expiry = _expiry();
        vm.prank(alice);
        uint256 id = escrow.createBracket(address(tsla), 2e18, a, b, expiry);
        assertEq(escrow.openSell(address(tsla)), 2e18);
        vm.prank(alice);
        escrow.cancelOrder(id);
        assertEq(escrow.openSell(address(tsla)), 0);
    }

    function test_Caps_LoweringCapsNeverBlocksCancelOrExecution() public {
        VeilstopEscrow.OrderParams memory p = _params(SL, 386e8, SLIPPAGE_BPS);
        uint256 filled = _create(alice, address(tsla), 2e18, p, keccak256("x"));
        uint256 cancelled = _stop(2e18, keccak256("y"));
        _caps(address(tsla), 0, 0, 0, 0);

        bytes32 c = _commit(alice, 1, SL, 386e8, keccak256("z"));
        uint64 expiry = _expiry();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooLarge.selector, 1, 0));
        escrow.createOrder(address(tsla), 1, c, expiry);

        vm.prank(alice);
        escrow.cancelOrder(cancelled);
        _setPrice(tslaFeed, 385e8);
        _execute(filled, p, keccak256("x"));
        assertEq(escrow.openSell(address(tsla)), 0);
    }

    function test_Caps_AreIndependentPerMarket() public {
        _caps(address(tsla), 0, 0, 0, 0);
        uint256 id = _create(alice, address(nvda), 10e18, _params(SL, 160e8, SLIPPAGE_BPS), SALT);
        assertEq(escrow.getOrder(id).amount, 10e18);
        assertEq(escrow.openSell(address(nvda)), 10e18);
        assertEq(escrow.openSell(address(tsla)), 0);
    }

    function test_SetCaps_OnlyOwnerKnownMarketAndOrderBelowOpen() public {
        VeilstopEscrow.SideCaps memory ok = VeilstopEscrow.SideCaps({maxOrder: 1, maxOpen: 2, minOrder: 0});
        VeilstopEscrow.SideCaps memory bad = VeilstopEscrow.SideCaps({maxOrder: 3, maxOpen: 2, minOrder: 0});
        VeilstopEscrow.SideCaps memory buyCaps = VeilstopEscrow.SideCaps({maxOrder: 5, maxOpen: 9, minOrder: 4});

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        escrow.setCaps(address(tsla), ok, ok);

        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.MarketNotEnabled.selector, address(0xBEEF)));
        escrow.setCaps(address(0xBEEF), ok, ok);
        vm.expectRevert(VeilstopEscrow.InvalidCaps.selector);
        escrow.setCaps(address(tsla), bad, ok);
        vm.expectRevert(VeilstopEscrow.InvalidCaps.selector);
        escrow.setCaps(address(tsla), ok, bad);

        vm.expectEmit(true, true, true, true, address(escrow));
        emit VeilstopEscrow.CapsUpdated(address(tsla), ok, buyCaps);
        escrow.setCaps(address(tsla), ok, buyCaps);
        vm.stopPrank();

        VeilstopEscrow.MarketCaps memory caps = escrow.getCaps(address(tsla));
        assertEq(caps.sell.maxOrder, 1);
        assertEq(caps.sell.maxOpen, 2);
        assertEq(caps.sell.minOrder, 0);
        assertEq(caps.buy.maxOrder, 5);
        assertEq(caps.buy.maxOpen, 9);
        assertEq(caps.buy.minOrder, 4);
    }

    function test_SetCaps_DisabledMarketCanStillBeCapped() public {
        vm.prank(admin);
        escrow.disableMarket(address(tsla));
        _caps(address(tsla), 0, 0, 0, 0);
        assertEq(escrow.getCaps(address(tsla)).sell.maxOpen, 0);
    }

    /// @dev Random creates, cancels and closes of expired orders by a stranger: the open total always
    /// equals the sum of open orders and the escrow's token balance, and never exceeds the cap.
    function testFuzz_Caps_OpenTotalMatchesOpenOrders(uint256 seed) public {
        address stranger = makeAddr("stranger");
        uint256[] memory ids = new uint256[](12);
        uint256 n;
        for (uint256 i; i < 24; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            if (r % 3 != 0 || n == 0) {
                uint256 amount = 1 + (r >> 8) % 2e18;
                if (escrow.openSell(address(tsla)) + amount > 5e18 || n == ids.length) continue;
                ids[n++] = _stop(amount, keccak256(abi.encode(seed, i, "salt")));
            } else {
                uint256 k = (r >> 8) % n;
                if (_status(ids[k]) == VeilstopEscrow.Status.Open) {
                    if ((r >> 4) % 2 == 0) {
                        vm.prank(alice);
                        escrow.cancelOrder(ids[k]);
                    } else {
                        // Every open order expires 30 days after creation.
                        vm.warp(block.timestamp + 31 days);
                        vm.prank(stranger);
                        escrow.closeExpired(ids[k]);
                    }
                }
            }
            uint256 sum;
            for (uint256 j; j < n; j++) {
                VeilstopEscrow.Order memory o = escrow.getOrder(ids[j]);
                if (o.status == VeilstopEscrow.Status.Open) sum += o.amount;
            }
            assertEq(escrow.openSell(address(tsla)), sum);
            assertEq(tsla.balanceOf(address(escrow)), sum);
            assertEq(tsla.balanceOf(stranger), 0, "a closer never receives the escrowed tokens");
            assertLe(sum, 5e18);
        }
    }
}
