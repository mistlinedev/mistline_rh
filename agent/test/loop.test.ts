import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";

import { Executor } from "../src/executor.ts";
import { OrderBook } from "../src/orderbook.ts";
import { TriggerLoop } from "../src/loop.ts";
import { agentKey, v1Key, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

test("end to end on fakes: an encrypted stop fills once when the price crosses it", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  const sent: Hex[] = [];
  const executor = new Executor({
    client: {
      simulateContract: async () => ({}) as never,
      estimateGas: async () => 1n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: "success" }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    ...fakeSigner(async (tx) => {
      sent.push(tx.data);
      reader.orders[0].status = 2;
      return `0x${"11".repeat(32)}` as Hex;
    }),
  });
  const logs: string[] = [];
  let session = true;
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => session, nowSec: async () => 1n, log: (l) => logs.push(l) });

  await placeOrder(reader, store, [{ kind: 0, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 }]);
  reader.market.feedPrice = 390_00000000n;
  assert.deepEqual([...(await loop.tick())], [["not-triggered", 1]]);
  assert.equal(loop.status.ordersWithKeys, 1);

  reader.market.feedPrice = 379_00000000n;
  session = false;
  assert.deepEqual([...(await loop.tick())], [["session-closed", 1]]);
  session = true;
  await loop.tick();
  assert.equal(sent.length, 1);
  assert.equal(loop.status.executed, 1);
  assert.equal(loop.status.openOrders, 0);
  await loop.tick();
  assert.equal(sent.length, 1);

  // Nothing the loop logs or reports contains the trigger, the salt or the kind.
  const text = JSON.stringify({ logs, status: loop.status });
  assert.ok(!text.includes("380"), text);
  assert.ok(!text.includes("38000000000"));
});

test("a failing read ends the tick but not the loop, and hides URLs", async () => {
  const reader = new FakeReader();
  reader.nextOrderId = async () => {
    throw new Error("HTTP request failed. URL: https://example.invalid/v2/secret-key");
  };
  const book = new OrderBook({ reader, store: new MemoryStore(), chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  const loop = new TriggerLoop({ book, reader, executor: {} as never, tokens: [], sessionOpen: () => true, nowSec: async () => 1n, log: () => {} });
  await loop.tick();
  assert.equal(loop.status.ticks, 1);
  assert.ok(loop.status.lastError && !loop.status.lastError.includes("secret-key"), loop.status.lastError ?? "");
});
