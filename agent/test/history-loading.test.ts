// The public /status count of open orders that wait for their market's round history (audit
// V6-02, recommendation 3). The watch alerts when it stays above zero, so a stuck history no longer
// looks like a healthy agent. The count must not tell trailing stops from other orders.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { OrderParams } from "@veilstop/shared";

import { TriggerLoop } from "../src/loop.ts";
import { OrderBook } from "../src/orderbook.ts";
import { agentKey, v1Key, CHAIN_ID, ESCROW, FakeReader, MemoryStore, placeOrder, TOKEN } from "./fixtures.ts";

const AMZN = "0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02";
const stopLeg: OrderParams = { kind: 0, triggerPrice: 300_00000000n, slippageBps: 100, trailBps: 0 };
const trailLeg: OrderParams = { kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 };

async function harness(reader: FakeReader, tokens: readonly string[] = [TOKEN], nowSec = 1n) {
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  // No fill is expected in these tests, so the executor is never reached.
  const loop = new TriggerLoop({ book, reader, executor: { pausedUntil: undefined, stats: { executed: 0, failed: 0 } } as never, tokens: tokens as never, sessionOpen: () => true, nowSec: async () => nowSec, log: () => {} });
  return { store, loop };
}

test("V6-02 status: the count is up while a long history loads, then back to zero, for every kind of order alike", async () => {
  const reader = new FakeReader();
  for (let i = 0; i < 5_999; i++) reader.push(390_00000000n, 110n + BigInt(i) * 10n);
  const { store, loop } = await harness(reader);
  assert.equal(loop.status.historyLoading, 0, "nothing open, nothing loading");
  // A stop-loss and a trailing stop from the same second. Both count, so the number does not say which is which.
  await placeOrder(reader, store, [stopLeg], { createdAt: 125n });
  await placeOrder(reader, store, [trailLeg], { createdAt: 125n });
  await loop.tick();
  assert.equal(loop.status.historyLoading, 2);
  let ticks = 1;
  while (loop.status.historyLoading > 0) {
    await loop.tick();
    assert.ok(++ticks < 20, "the walk back finishes");
  }
  assert.ok(ticks >= 3, `6,000 rounds at 2,000 a tick take several ticks, took ${ticks}`);
  // The status holds plain numbers and times, nothing about a single order.
  for (const [key, value] of Object.entries(loop.status)) {
    // The scan progress (audit F9-01) is the one nested record, and holds only ids, counts and a flag.
    const values = key === "scan" && value !== null ? Object.values(value) : [value];
    for (const v of values) assert.ok(v === null || typeof v === "number" || typeof v === "string" || (key === "scan" && typeof v === "boolean"), key);
  }
  assert.doesNotMatch(JSON.stringify(loop.status), /30000000000|300\.00|trail|kind/i);
});

test("V6-02 status: a lone trailing stop and a lone stop-loss from the same second give the same count", async () => {
  const counts: number[][] = [];
  for (const leg of [trailLeg, stopLeg]) {
    const reader = new FakeReader();
    for (let i = 0; i < 5_999; i++) reader.push(390_00000000n, 110n + BigInt(i) * 10n);
    const { store, loop } = await harness(reader);
    await placeOrder(reader, store, [leg], { createdAt: 125n });
    const seen: number[] = [];
    do {
      await loop.tick();
      seen.push(loop.status.historyLoading);
      assert.ok(seen.length < 20, "the walk back finishes");
    } while (loop.status.historyLoading > 0);
    counts.push(seen);
  }
  assert.equal(counts[0][0], 1, "the order counts while its history loads");
  assert.deepEqual(counts[0], counts[1], "tick by tick the trailing stop and the stop-loss read alike");
});

/** A market whose feed address read always fails, so its history is never built. */
class NoFeedReader extends FakeReader {
  override async marketFeed(): Promise<never> {
    throw new Error("HTTP request failed. Status: 429");
  }
}

test("V6-02 status: a history that never loads keeps the count above zero tick after tick", async () => {
  const reader = new NoFeedReader();
  const { store, loop } = await harness(reader);
  await placeOrder(reader, store, [stopLeg]);
  for (let i = 0; i < 10; i++) await loop.tick();
  assert.equal(loop.status.historyLoading, 1);
  assert.equal(loop.status.lastError, null, "the tick itself is healthy, only the count shows the problem");
});

test("V6-02 status: expired orders and orders on a market this agent does not run are not counted", async () => {
  const reader = new NoFeedReader();
  const { store, loop } = await harness(reader, [AMZN], 1_000n);
  // On TOKEN, which is not in this agent's markets.
  await placeOrder(reader, store, [stopLeg]);
  await loop.tick();
  assert.equal(loop.status.historyLoading, 0);

  const own = new NoFeedReader();
  const h = await harness(own, [TOKEN], 1_000n);
  await placeOrder(own, h.store, [stopLeg], { expiry: 999n });
  await placeOrder(own, h.store, [stopLeg], { expiry: 1_000n });
  await h.loop.tick();
  assert.equal(h.loop.status.historyLoading, 1, "only the order that has not expired at chain time 1000");
});
