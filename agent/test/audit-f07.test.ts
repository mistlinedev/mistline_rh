// Regression for F-07 of the external review of 2026-11-30 (was audits/poc/f07-revert-reveals-open-order.test.ts).
// The executor simulates again once the NEAR signature is back and drops the signed transaction when
// that fails, so a price bounce during the signature no longer publishes the leg of an open order.
// Failure log lines carry no order id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, zeroHash, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { Executor, type TxRequest } from "../src/executor.ts";
import type { TrackedOrder } from "../src/decide.ts";
import { OrderBook } from "../src/orderbook.ts";
import { TriggerLoop } from "../src/loop.ts";
import { agentKey, v1Key, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

const SALT = `0x${"5a".repeat(32)}` as Hex;
const leg = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 }, salt: SALT };
const order: TrackedOrder = { id: 9n, owner: OWNER, buy: false, token: TOKEN, amount: 5n * 10n ** 18n, expiry: 2_000_000_000n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs: [leg] };

test("F-07 fixed: a price bounce during the signature drops the signed transaction instead of broadcasting it", async () => {
  const events: string[] = [];
  const broadcast: Hex[] = [];
  const signedNonces: number[] = [];
  let clock = 0;
  let bounce = true;
  // Feed 379.90 when the agent simulates (stop at 380 crossed). During the ten seconds the signature
  // takes, a new round prints 380.50, so the escrow would answer TriggerNotMet.
  let feed = 379_90000000n;
  const signed = new Map<Hex, TxRequest>();
  const executor = new Executor({
    client: {
      simulateContract: async () => {
        events.push(`simulate at feed ${feed}`);
        if (feed > leg.params.triggerPrice) throw new Error("TriggerNotMet");
        return {} as never;
      },
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: feed > leg.params.triggerPrice ? "reverted" : "success" }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => clock,
    sign: async (tx) => {
      events.push("request_signature");
      signedNonces.push(tx.nonce);
      clock += 10_000;
      if (bounce) feed = 380_50000000n;
      const raw = `0x${signed.size.toString(16).padStart(4, "0")}` as Hex;
      signed.set(raw, tx);
      return raw;
    },
    broadcast: async (raw) => {
      events.push(`broadcast at feed ${feed}`);
      broadcast.push(signed.get(raw)!.data);
      return `0x${"33".repeat(32)}` as Hex;
    },
  });

  const result = await executor.execute(order, leg);
  assert.deepEqual(events, ["simulate at feed 37990000000", "request_signature", "simulate at feed 38050000000"]);
  assert.deepEqual(result, { status: "failed", why: "resimulation: Error" });
  assert.equal(broadcast.length, 0, "nothing reaches the chain, so the leg stays private");
  assert.equal(executor.stats.executed, 0);

  // The price is back through the stop. The dropped transaction's nonce was never sent, so it is used again.
  feed = 379_90000000n;
  bounce = false;
  clock += 15_000;
  assert.equal((await executor.execute(order, leg)).status, "executed");
  assert.deepEqual(signedNonces, [0, 0]);
  assert.equal(broadcast.length, 1);
  const call = decodeFunctionData({ abi: veilstopEscrowAbi, data: broadcast[0] });
  assert.equal(call.functionName, "execute");
});

test("F-07 fixed: a failed attempt is logged without the order id and counted in total only", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  const executor = new Executor({
    client: {
      simulateContract: async () => {
        throw new Error("SlippageExceeded");
      },
      estimateGas: async () => 1n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: "success" }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    ...fakeSigner(async () => zeroHash),
  });
  const logs: string[] = [];
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => 1n, log: (l) => logs.push(l) });
  for (let i = 0; i < 7; i++) await placeOrder(reader, store, [leg.params]);
  reader.market.feedPrice = 379_00000000n;
  await loop.tick();

  assert.deepEqual(logs, Array(7).fill("Order not executed (simulation: Error)"));
  assert.equal(loop.status.failedAttempts, 7);
  assert.ok(!JSON.stringify(loop.status).match(/"id"|orderId/), "the status names no order");
});
