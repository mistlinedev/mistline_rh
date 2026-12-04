import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, parseEther, serializeTransaction } from "viem";

import { MAX_TRANSFER_GAS, MIN_TRANSFER_GAS, ownerWithdrawEthArgs, parseAgentEthArgs, transferGasLimit, withdrawValue } from "../scripts/agent-eth.ts";

const TO = "0x2377e3732D16EBF9f0c907A5455815f21032b838";

test("prove needs no target and defaults to testnet", () => {
  const a = parseAgentEthArgs(["prove"]);
  assert.equal(a.command, "prove");
  assert.equal(a.network, "testnet");
  assert.equal(a.send, false);
  assert.equal(parseAgentEthArgs(["prove", "--network", "mainnet", "--contract", "mistline.near"]).contract, "mistline.near");
});

test("withdraw needs a target and exactly one of --amount or --all, and only sends with --send", () => {
  assert.throws(() => parseAgentEthArgs(["withdraw", "--all"]), /--to/);
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", TO]), /exactly one/);
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", TO, "--all", "--amount", "0.1"]), /exactly one/);
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", TO, "--amount", "0"]), /above 0/);
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", "0x1234", "--all"]));
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", TO, "--all", "--network", "devnet"]));
  const a = parseAgentEthArgs(["withdraw", "--to", TO.toLowerCase(), "--amount", "0.001"]);
  assert.equal(a.to, TO);
  assert.equal(a.amount, parseEther("0.001"));
  assert.equal(a.send, false);
  assert.equal(parseAgentEthArgs(["withdraw", "--to", TO, "--all", "--send", "--network", "testnet"]).send, true);
  // A broadcast must name its network (audit F10-05).
  assert.throws(() => parseAgentEthArgs(["withdraw", "--to", TO, "--all", "--send"]), /needs --network/);
  assert.throws(() => parseAgentEthArgs(["sweep"]), /usage/);
});

test("the withdrawn value always leaves the transfer fee on the agent", () => {
  assert.equal(withdrawValue(1000n, 100n, undefined), 900n);
  assert.equal(withdrawValue(1000n, 100n, 900n), 900n);
  assert.throws(() => withdrawValue(1000n, 100n, 901n), /does not cover/);
  assert.throws(() => withdrawValue(100n, 100n, undefined), /nothing to withdraw/);
  assert.throws(() => withdrawValue(0n, 100n, undefined), /nothing to withdraw/);
});

test("--via defaults to owner, takes account, and refuses anything else", () => {
  assert.equal(parseAgentEthArgs(["prove"]).via, "owner");
  assert.equal(parseAgentEthArgs(["prove", "--via", "account"]).via, "account");
  assert.equal(parseAgentEthArgs(["withdraw", "--to", TO, "--all", "--owner", "abc.near"]).owner, "abc.near");
  assert.throws(() => parseAgentEthArgs(["prove", "--via", "mpc"]), /owner or account/);
});

test("owner_withdraw_eth args carry the fields the contract hashes, the same hash viem signs", () => {
  const tx = { chainId: 4663, nonce: 5, maxPriorityFeePerGas: 1000n, maxFeePerGas: 20_000_000n, gas: 21_000n, to: TO, value: 1_234_567_890_123_456n } as const;
  const args = ownerWithdrawEthArgs(tx);
  assert.deepEqual(args, { chain_id: "4663", nonce: "5", max_priority_fee_per_gas: "1000", max_fee_per_gas: "20000000", gas_limit: "21000", to: TO, value: "1234567890123456" });
  // Same vector as hash_matches_viem_vectors in near-agent-contract/src/internal/withdraw_tests.rs.
  assert.equal(keccak256(serializeTransaction({ type: "eip1559", ...tx })), "0xd609d715bc41c5797762547e207e081e744a95a8a3b5eff6b87e65f0f91a2c45");
});

test("owner_withdraw_eth args refuse what the contract would sign differently", () => {
  const tx = { chainId: 4663, nonce: 0, maxPriorityFeePerGas: 0n, maxFeePerGas: 1n, gas: 21_000n, to: TO, value: 1n } as const;
  assert.throws(() => ownerWithdrawEthArgs({ ...tx, gas: 20_999n }), /gas limit of 21000 to 50000/);
  assert.throws(() => ownerWithdrawEthArgs({ ...tx, gas: 50_001n }), /gas limit of 21000 to 50000/);
  assert.equal(ownerWithdrawEthArgs({ ...tx, gas: 21_915n }).gas_limit, "21915");
  assert.throws(() => ownerWithdrawEthArgs({ ...tx, data: "0x1234" }), /no calldata/);
  assert.throws(() => ownerWithdrawEthArgs({ ...tx, value: 0n }), /above 0/);
  assert.doesNotThrow(() => ownerWithdrawEthArgs({ ...tx, data: "0x" }));
});

test("the gas limit follows the chain estimate within the contract's bounds (audit F10-03)", () => {
  assert.equal(MIN_TRANSFER_GAS, 21_000n);
  assert.equal(MAX_TRANSFER_GAS, 50_000n);
  // Chain 4663 estimated 21915 for a plain transfer on 2026-12-04: 10 percent headroom on top.
  assert.equal(transferGasLimit(21_915n), 24_106n);
  assert.equal(transferGasLimit(21_000n), 23_100n);
  assert.equal(transferGasLimit(48_000n), 50_000n);
  assert.equal(transferGasLimit(50_000n), 50_000n);
  assert.throws(() => transferGasLimit(50_001n), /above the 50000/);
  // Same vector as transfer_hash_with_a_gas_limit_matches_viem in near-agent-contract/src/internal/withdraw_tests.rs.
  const tx = { chainId: 4663, nonce: 0, maxPriorityFeePerGas: 0n, maxFeePerGas: 40_000_000n, gas: 21_915n, to: `0x${"11".repeat(20)}`, value: 1n } as const;
  assert.equal(keccak256(serializeTransaction({ type: "eip1559", ...tx })), "0x7afd89b606eb6f8bc7da02b173b617cf3a5769f98c1c569bd7193137cf31e4f5");
});
