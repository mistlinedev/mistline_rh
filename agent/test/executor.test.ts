import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, zeroHash, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { Executor } from "../src/executor.ts";
import type { TrackedOrder } from "../src/decide.ts";
import { ANCHOR, ESCROW, fakeSigner, OWNER, TOKEN } from "./fixtures.ts";

const leg = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 5n, slippageBps: 10, trailBps: 0 }, salt: `0x${"ab".repeat(32)}` as Hex };
const order = (id: bigint): TrackedOrder => ({ id, owner: OWNER, buy: false, token: TOKEN, amount: 1n, expiry: 10n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs: [leg] });

function harness(opts: { simulate?: () => void; send?: () => void; receipt?: () => "success" | "reverted" } = {}) {
  const sent: Array<{ nonce: number; gas: bigint; data: Hex }> = [];
  let clock = 0;
  let chainNonce = 7;
  const client = {
    simulateContract: async () => {
      opts.simulate?.();
      return {} as never;
    },
    estimateGas: async () => 100_000n,
    getTransactionCount: async () => chainNonce,
    waitForTransactionReceipt: async () => ({ status: opts.receipt?.() ?? "success" }) as never,
  };
  const executor = new Executor({
    client: client as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => clock,
    backoffMs: 1000,
    ...fakeSigner(async (tx) => {
      opts.send?.();
      sent.push(tx);
      return `0x${String(sent.length).padStart(64, "0")}` as Hex;
    }),
  });
  return { executor, sent, advance: (ms: number) => (clock += ms), setChainNonce: (n: number) => (chainNonce = n) };
}

test("sends execute with the revealed leg, explicit nonce and gas buffer", async () => {
  const { executor, sent } = harness();
  const r = await executor.execute(order(3n), leg);
  assert.equal(r.status, "executed");
  assert.equal(sent[0].nonce, 7);
  assert.equal(sent[0].gas, 130_000n);
  const call = decodeFunctionData({ abi: veilstopEscrowAbi, data: sent[0].data });
  assert.equal(call.functionName, "execute");
  assert.deepEqual(call.args, [3n, { kind: 0, triggerPrice: 5n, slippageBps: 10, trailBps: 0 }, leg.salt]);
});

test("never executes the same order twice and counts nonces locally", async () => {
  const { executor, sent } = harness();
  await executor.execute(order(1n), leg);
  assert.deepEqual(await executor.execute(order(1n), leg), { status: "skipped", why: "done" });
  await executor.execute(order(2n), leg);
  assert.deepEqual(sent.map((s) => s.nonce), [7, 8]);
});

test("a failed simulation sends nothing and waits a flat delay, not a growing one", async () => {
  let fail = true;
  const { executor, sent, advance } = harness({ simulate: () => { if (fail) throw new Error("TriggerNotMet(1,2)"); } });
  const r = await executor.execute(order(1n), leg);
  assert.equal(r.status, "failed");
  assert.equal(r.status === "failed" && r.why, "simulation: Error");
  assert.deepEqual(await executor.execute(order(1n), leg), { status: "skipped", why: "backoff" });
  advance(5000);
  assert.equal((await executor.execute(order(1n), leg)).status, "failed");
  advance(4999);
  assert.deepEqual(await executor.execute(order(1n), leg), { status: "skipped", why: "backoff" });
  advance(1);
  fail = false;
  assert.equal((await executor.execute(order(1n), leg)).status, "executed");
  assert.equal(sent.length, 1);
});

test("a send error resyncs the nonce from the chain", async () => {
  let boom = true;
  const h = harness({ send: () => { if (boom) { boom = false; throw new Error("nonce too low"); } } });
  assert.equal((await h.executor.execute(order(1n), leg)).status, "failed");
  h.setChainNonce(9);
  h.advance(1000);
  assert.equal((await h.executor.execute(order(1n), leg)).status, "executed");
  assert.equal(h.sent[0].nonce, 9);
});

test("an onchain revert is a failure, not a fill", async () => {
  const { executor } = harness({ receipt: () => "reverted" });
  const r = await executor.execute(order(1n), leg);
  assert.equal(r.status, "failed");
  assert.equal(executor.stats.executed, 0);
});
