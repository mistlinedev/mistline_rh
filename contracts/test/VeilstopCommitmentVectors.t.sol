// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {VeilstopEscrow} from "../src/VeilstopEscrow.sol";
import {MockERC20} from "./mocks/Mocks.sol";

/// @notice Checks that VeilstopEscrow.computeCommitment returns the hashes that the TypeScript
/// package computed for the shared vectors in packages/shared/test/fixtures/commitment-vectors.json.
/// The browser builds commitments with that package, so a mismatch would make every order unexecutable.
contract VeilstopCommitmentVectorsTest is Test {
    string internal constant FIXTURE = "../packages/shared/test/fixtures/commitment-vectors.json";
    uint256 internal constant VECTOR_COUNT = 6;

    struct Vector {
        uint256 chainId;
        address escrow;
        address owner;
        address token;
        uint256 amount;
        uint64 expiry;
        VeilstopEscrow.OrderParams params;
        bytes32 salt;
        bytes32 commitment;
    }

    MockERC20 internal usdg;

    function setUp() public {
        usdg = new MockERC20("Global Dollar", "USDG", 6);
    }

    function test_CommitmentsMatchSharedVectors() public {
        string memory json = vm.readFile(FIXTURE);
        for (uint256 i; i < VECTOR_COUNT; ++i) {
            Vector memory v = _read(json, string.concat(".vectors[", vm.toString(i), "]"));
            VeilstopEscrow escrow = _escrowAt(v.escrow);
            assertEq(escrow.COMMITMENT_TAG(), vm.parseJsonBytes32(json, ".tag"), "tag mismatch");
            vm.chainId(v.chainId);
            bytes32 got = escrow.computeCommitment(v.owner, v.token, v.amount, v.expiry, v.params, v.salt);
            assertEq(got, v.commitment, string.concat("vector ", vm.toString(i)));
        }
    }

    function _escrowAt(address where) internal returns (VeilstopEscrow) {
        if (where.code.length == 0) {
            deployCodeTo(
                "VeilstopEscrow.sol:VeilstopEscrow", abi.encode(address(this), address(usdg), address(this), uint256(0)), where
            );
        }
        return VeilstopEscrow(where);
    }

    function _read(string memory json, string memory k) internal pure returns (Vector memory v) {
        v.chainId = vm.parseJsonUint(json, string.concat(k, ".chainId"));
        v.escrow = vm.parseJsonAddress(json, string.concat(k, ".escrow"));
        v.owner = vm.parseJsonAddress(json, string.concat(k, ".owner"));
        v.token = vm.parseJsonAddress(json, string.concat(k, ".token"));
        v.amount = vm.parseJsonUint(json, string.concat(k, ".amount"));
        v.expiry = uint64(vm.parseJsonUint(json, string.concat(k, ".expiry")));
        v.params.kind = uint8(vm.parseJsonUint(json, string.concat(k, ".kind")));
        v.params.triggerPrice = vm.parseJsonUint(json, string.concat(k, ".triggerPrice"));
        v.params.slippageBps = uint16(vm.parseJsonUint(json, string.concat(k, ".slippageBps")));
        v.params.trailBps = uint16(vm.parseJsonUint(json, string.concat(k, ".trailBps")));
        v.salt = vm.parseJsonBytes32(json, string.concat(k, ".salt"));
        v.commitment = vm.parseJsonBytes32(json, string.concat(k, ".commitment"));
    }
}
