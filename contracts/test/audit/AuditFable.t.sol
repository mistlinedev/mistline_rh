// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VeilstopEscrow} from "../../src/VeilstopEscrow.sol";
import {VeilstopEscrowBase} from "../VeilstopEscrowBase.t.sol";

/// @notice Regression tests for the external review of 2026-11-30.
/// These were Fable's proofs of concept for F-01 and F-03, which passed by showing the vulnerable
/// behaviour. After the fixes (a per-side minOrder in SideCaps and the permissionless closeExpired) they
/// are regression tests that assert the fixed behaviour, so a regression makes them fail. The original
/// test names are given on each test.
contract AuditFableTest is VeilstopEscrowBase {
    uint8 internal constant SL = 0;
    uint8 internal constant TP = 1;
    uint8 internal constant BUY_STOP = 4;

    /// @dev MAX_SIGNATURES_PER_HOUR in near-agent-contract/src/veilstop.rs.
    uint256 internal constant SIGNATURES_PER_HOUR = 120;
    /// @dev Testnet minimum per order from ops/scripts/deploy-testnet.ts: 0.01 TSLA and 5 USDG.
    uint128 internal constant SELL_MIN = 1e16;
    uint128 internal constant BUY_MIN = 5e6;

    address internal mallory = makeAddr("mallory");

    function setUp() public override {
        super.setUp();
        // The testnet caps from ops/scripts/deploy-testnet.ts: sell 0.01 to 5 TSLA per order and 50 open,
        // buy 5 to 2,000 USDG per order and 20,000 open.
        vm.prank(admin);
        escrow.setCaps(
            address(tsla),
            VeilstopEscrow.SideCaps({maxOrder: 5e18, maxOpen: 50e18, minOrder: SELL_MIN}),
            VeilstopEscrow.SideCaps({maxOrder: 2_000e6, maxOpen: 20_000e6, minOrder: BUY_MIN})
        );
        vm.startPrank(mallory);
        tsla.approve(address(escrow), type(uint256).max);
        usdg.approve(address(escrow), type(uint256).max);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // F-01: dust orders used to be free to create and each one cost the agent one signed transaction
    // ---------------------------------------------------------------------------------------------

    /// @notice Was test_Audit_F01_DustOrdersCostTheAgentOneTransactionEach. The PoC created 120 one-wei
    /// sell orders behind a take-profit that any price meets. The escrow now refuses each of them with
    /// OrderTooSmall, and a fill at the minimum of 0.01 TSLA pays its owner real USDG.
    function test_Audit_F01_DustSellOrdersAreRefused() public {
        tsla.mint(mallory, SIGNATURES_PER_HOUR);
        VeilstopEscrow.OrderParams memory p = _params(TP, 1, 0);
        for (uint256 i = 0; i < SIGNATURES_PER_HOUR; i++) {
            uint64 expiry = _expiry();
            bytes32 commitment = escrow.computeCommitment(mallory, address(tsla), 1, expiry, p, bytes32(i + 1));
            vm.prank(mallory);
            vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooSmall.selector, 1, SELL_MIN));
            escrow.createOrder(address(tsla), 1, commitment, expiry);
        }
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(escrow.nextOrderId(), 1, "no order was created");

        // One wei under the minimum is still refused, the minimum itself is accepted.
        tsla.mint(mallory, SELL_MIN);
        uint64 exp = _expiry();
        bytes32 c = escrow.computeCommitment(mallory, address(tsla), SELL_MIN - 1, exp, p, bytes32("under"));
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooSmall.selector, SELL_MIN - 1, SELL_MIN));
        escrow.createOrder(address(tsla), SELL_MIN - 1, c, exp);

        // The fill below needs room for the pool fee, so this leg allows the usual slippage.
        VeilstopEscrow.OrderParams memory fill = _params(TP, 1, SLIPPAGE_BPS);
        uint256 id = _create(mallory, address(tsla), SELL_MIN, fill, bytes32("min"));
        uint256 usdgBefore = usdg.balanceOf(mallory);
        uint256 out = _execute(id, fill, bytes32("min"));
        // 0.01 TSLA at 388 USD is about 3.88 USDG, so a fill at the minimum is not a free transaction.
        assertGt(out, 3e6);
        assertEq(usdg.balanceOf(mallory) - usdgBefore, out);
    }

    /// @notice Was test_Audit_F01_DustBuyOrderAlsoExecutes. A thousandth of a cent of USDG behind a buy
    /// stop that is already met is now refused, and the minimum of 5 USDG still fills.
    function test_Audit_F01_DustBuyOrderIsRefused() public {
        usdg.mint(mallory, BUY_MIN);
        VeilstopEscrow.OrderParams memory p = _params(BUY_STOP, 1, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(mallory, address(tsla), 1_000, expiry, p, bytes32("dust"));
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderTooSmall.selector, 1_000, BUY_MIN));
        escrow.createBuyOrder(address(tsla), 1_000, commitment, expiry);
        assertEq(escrow.openBuy(address(tsla)), 0);

        commitment = escrow.computeCommitment(mallory, address(tsla), BUY_MIN, expiry, p, bytes32("min"));
        vm.prank(mallory);
        uint256 id = escrow.createBuyOrder(address(tsla), BUY_MIN, commitment, expiry);
        assertGt(_execute(id, p, bytes32("min")), 0);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Executed));
    }

    // ---------------------------------------------------------------------------------------------
    // F-03: the open cap could be parked full at no cost, and expired orders kept holding it
    // ---------------------------------------------------------------------------------------------

    /// @notice Was test_Audit_F03_OpenCapParkedByExpiredOrdersLocksEveryoneOut. One account fills the
    /// sell side's open cap with orders nobody can fill (junk commitments, one second of lifetime). Until
    /// they expire everyone else gets CapReached. Once they have expired, Alice closes them with
    /// closeExpired: the tokens go back to the attacker, never to the caller, the cap is free again and
    /// Alice's order goes in.
    function test_Audit_F03_ExpiredParkedOrdersCanBeClosedByAnyone() public {
        tsla.mint(mallory, 50e18);
        uint64 shortExpiry = uint64(block.timestamp + 1);
        uint256[] memory ids = new uint256[](10);
        vm.startPrank(mallory);
        for (uint256 i = 0; i < 10; i++) {
            ids[i] = escrow.createOrder(address(tsla), 5e18, bytes32(i + 1), shortExpiry);
        }
        vm.stopPrank();
        assertEq(escrow.openSell(address(tsla)), 50e18);

        // Before expiry the parked orders still hold the cap, and they cannot be closed yet.
        VeilstopEscrow.OrderParams memory p = _params(SL, 380e8, SLIPPAGE_BPS);
        uint64 expiry = _expiry();
        bytes32 commitment = escrow.computeCommitment(alice, address(tsla), SELL_MIN, expiry, p, bytes32("alice"));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.CapReached.selector, 50e18 + SELL_MIN, 50e18));
        escrow.createOrder(address(tsla), SELL_MIN, commitment, expiry);
        vm.warp(shortExpiry);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(VeilstopEscrow.OrderNotExpired.selector, shortExpiry));
        escrow.closeExpired(ids[0]);

        // One second later every parked order is expired and Alice clears them herself.
        vm.warp(shortExpiry + 1);
        uint256 aliceBefore = tsla.balanceOf(alice);
        for (uint256 i = 0; i < 10; i++) {
            assertTrue(escrow.isExpired(ids[i]));
            vm.prank(alice);
            escrow.closeExpired(ids[i]);
            assertEq(uint8(_status(ids[i])), uint8(VeilstopEscrow.Status.Cancelled));
        }
        assertEq(escrow.openSell(address(tsla)), 0);
        assertEq(tsla.balanceOf(mallory), 50e18, "the tokens go back to the order owner");
        assertEq(tsla.balanceOf(alice), aliceBefore, "the closer receives nothing");

        expiry = _expiry();
        commitment = escrow.computeCommitment(alice, address(tsla), SELL_MIN, expiry, p, bytes32("alice"));
        vm.prank(alice);
        uint256 id = escrow.createOrder(address(tsla), SELL_MIN, commitment, expiry);
        assertEq(escrow.openSell(address(tsla)), SELL_MIN);
        assertEq(uint8(_status(id)), uint8(VeilstopEscrow.Status.Open));

        // cancelOrder is unchanged: still only the order's owner.
        vm.prank(admin);
        vm.expectRevert(VeilstopEscrow.NotOrderOwner.selector);
        escrow.cancelOrder(id);
    }
}
