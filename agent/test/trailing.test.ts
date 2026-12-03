import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, zeroHash, type Address, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { decide, type LegSecret, type MarketView, type TrackedOrder } from "../src/decide.ts";
import { Executor } from "../src/executor.ts";
import { FeedHistory, type FeedReader, type Round } from "../src/feed-history.ts";
import { TriggerLoop } from "../src/loop.ts";
import { OrderBook } from "../src/orderbook.ts";
import { agentKey, v1Key, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, FEED, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

const trailLeg = { commitment: zeroHash, params: { kind: 2 as const, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }, salt: zeroHash };
const stopLeg = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 350_00000000n, slippageBps: 100, trailBps: 0 }, salt: zeroHash };
const market: MarketView = { enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true, feedPrice: 399_00000000n };
const order = (legs: LegSecret[] = [trailLeg]): TrackedOrder => ({ id: 1n, owner: OWNER, buy: false, token: TOKEN, amount: 1n, expiry: 10_000n, createdAt: 500n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs });

/** A feed whose rounds can carry proxy-style IDs. */
class ListFeed implements FeedReader {
  rounds_: Round[];
  reads = 0;
  constructor(rounds: Round[]) {
    this.rounds_ = rounds;
  }
  async latestRound() {
    return this.rounds_[this.rounds_.length - 1];
  }
  async rounds(_feed: string, ids: readonly bigint[]) {
    this.reads += ids.length;
    return ids.map((id) => this.rounds_.find((r) => r.roundId === id));
  }
}

const path = (base: bigint, points: Array<[number, number]>): Round[] =>
  points.map(([price, at], i) => ({ roundId: base + BigInt(i + 1), answer: BigInt(price) * 10n ** 8n, updatedAt: BigInt(at) }));

// ---------------------------------------------------------------------------------------------
// decide
// ---------------------------------------------------------------------------------------------

test("a trailing leg fires at exactly the trail below the peak and carries the peak round", () => {
  const d = decide(order(), market, 1n, true, { roundId: 7n, price: 420_00000000n });
  assert.deepEqual(d, { action: "execute", leg: trailLeg, peakRoundId: 7n });
  const above = decide(order(), { ...market, feedPrice: 399_00000001n }, 1n, true, { roundId: 7n, price: 420_00000000n });
  assert.deepEqual(above, { action: "wait", reason: "not-triggered" });
});

test("a trailing leg waits while the history loads and when no round counts yet", () => {
  assert.deepEqual(decide(order(), market, 1n, true, "loading"), { action: "wait", reason: "history-loading" });
  assert.deepEqual(decide(order(), market, 1n, true, null), { action: "wait", reason: "not-triggered" });
});

test("a bracket of stop-loss floor and trailing stop picks whichever leg is met", () => {
  const legs = [stopLeg, trailLeg];
  const peak = { roundId: 3n, price: 420_00000000n };
  assert.equal((decide(order(legs), { ...market, feedPrice: 349_00000000n }, 1n, true, "loading") as { leg: unknown }).leg, stopLeg);
  const d = decide(order(legs), market, 1n, true, peak);
  assert.equal(d.action === "execute" && d.leg, trailLeg);
  // The session and band gates still apply after the trail is met.
  assert.deepEqual(decide(order(), market, 1n, false, peak), { action: "wait", reason: "session-closed" });
  assert.deepEqual(decide(order(), { ...market, withinBand: false }, 1n, true, peak), { action: "wait", reason: "out-of-band" });
});

// ---------------------------------------------------------------------------------------------
// FeedHistory
// ---------------------------------------------------------------------------------------------

/** An order's peak anchor: its start round on FEED, or a creation time when the market moved to another feed. */
const anchor = (startRound: bigint, createdAt = 0n, startFeed: Address = FEED) => ({ createdAt, startFeed, startRound });
const OTHER_FEED: Address = "0x00000000000000000000000000000000000000ee";

test("on the start feed the peak counts the start round and every round after it", async () => {
  const feed = new ListFeed(path(0n, [[500, 100], [388, 200], [420, 600], [399, 700]]));
  const h = new FeedHistory(FEED, feed);
  await h.sync(100n);
  // Round 1 (500) is older than the start round, so it never counts.
  assert.deepEqual(h.peak(anchor(2n, 500n)), { roundId: 3n, price: 420_00000000n });
  assert.deepEqual(h.peak(anchor(1n, 150n)), { roundId: 1n, price: 500_00000000n });
  // The start round counts on its own, before any newer round exists.
  assert.deepEqual(h.peak(anchor(4n, 800n)), { roundId: 4n, price: 399_00000000n });
});

test("a round published in the creation second counts by its id, not by its time", async () => {
  const feed = new ListFeed(path(0n, [[420, 100], [388, 200]]));
  const h = new FeedHistory(FEED, feed);
  await h.sync(100n);
  // Both orders were created at 200. One landed after round 2 in that block, the other before it.
  assert.deepEqual(h.peak(anchor(2n, 200n)), { roundId: 2n, price: 388_00000000n });
  assert.deepEqual(h.peak(anchor(1n, 200n)), { roundId: 1n, price: 420_00000000n });
});

test("on a feed the market moved to after creation only rounds after the creation second count", async () => {
  const feed = new ListFeed(path(0n, [[430, 100], [410, 200], [420, 200], [415, 300]]));
  const h = new FeedHistory(OTHER_FEED, feed);
  await h.sync(100n);
  assert.deepEqual(h.peak(anchor(9n, 200n)), { roundId: 4n, price: 415_00000000n }, "the start round is ignored on another feed");
  assert.deepEqual(h.peak(anchor(9n, 150n)), { roundId: 3n, price: 420_00000000n });
  assert.equal(h.peak(anchor(9n, 300n)), null);
  // The start feed in another case is still the start feed: the round rule applies, not the time rule.
  assert.deepEqual(h.peak(anchor(2n, 300n, OTHER_FEED.toUpperCase().replace("0X", "0x") as Address)), { roundId: 3n, price: 420_00000000n });
});

test("the history walks back in bounded steps and reports loading until it reaches the order", async () => {
  const points: Array<[number, number]> = [];
  for (let i = 0; i < 50; i++) points.push([400 + (i === 5 ? 100 : 0), 1_000 + i * 10]);
  const feed = new ListFeed(path(1n << 64n, points));
  const h = new FeedHistory(FEED, feed, { batch: 7, maxBackfillPerSync: 14 });
  const createdAt = 1_000n + 4n * 10n + 5n; // between round 5 and round 6
  const order = anchor((1n << 64n) + 5n, createdAt);
  await h.sync(createdAt);
  assert.equal(h.peak(order), "loading");
  assert.equal(feed.reads, 14);
  for (let i = 0; i < 3; i++) await h.sync(createdAt);
  const peak = h.peak(order);
  assert.deepEqual(peak, { roundId: (1n << 64n) + 6n, price: 500_00000000n });
  // Reads stop once the window is covered.
  const before = feed.reads;
  await h.sync(createdAt);
  assert.equal(feed.reads, before);
});

test("the history reads only new rounds forward and stops at the first round of a phase", async () => {
  const base = 3n << 64n;
  const feed = new ListFeed(path(base, [[400, 100], [410, 200], [405, 300]]));
  const h = new FeedHistory(FEED, feed);
  await h.sync(50n);
  assert.equal(h.size, 3);
  assert.deepEqual(h.peak(anchor(base + 1n, 50n)), { roundId: base + 2n, price: 410_00000000n });
  feed.rounds_.push(...path(base + 3n, [[430, 400], [420, 500]]));
  const before = feed.reads;
  await h.sync(50n);
  assert.equal(feed.reads - before, 1, "only the round between the old and the new latest");
  assert.deepEqual(h.peak(anchor(base + 1n, 50n)), { roundId: base + 4n, price: 430_00000000n });
});

test("a phase change keeps the old phase, read to its end, for orders created before it", async () => {
  const p1 = 1n << 64n;
  const p2 = 2n << 64n;
  const feed = new ListFeed(path(p1, [[400, 100], [600, 200]]));
  const h = new FeedHistory(FEED, feed);
  await h.sync(50n);
  // Phase 1 published one more round (650) the agent never saw, then the feed moved to phase 2.
  feed.rounds_ = [...feed.rounds_, ...path(p1 + 2n, [[650, 250]]), ...path(p2, [[380, 300]])];
  await h.sync(50n);
  assert.equal(h.size, 4);
  assert.deepEqual(h.peak(anchor(p1 + 1n, 50n)), { roundId: p1 + 3n, price: 650_00000000n });
  assert.deepEqual(h.peak(anchor(p1 + 3n, 260n)), { roundId: p1 + 3n, price: 650_00000000n });
  assert.deepEqual(h.peak(anchor(p2 + 1n, 300n)), { roundId: p2 + 1n, price: 380_00000000n });
  // An agent that starts after the change cannot see phase 1, so it measures from phase 2: later, never earlier.
  const fresh = new FeedHistory(FEED, feed);
  await fresh.sync(50n);
  assert.deepEqual(fresh.peak(anchor(p1 + 1n, 50n)), { roundId: p2 + 1n, price: 380_00000000n });
  // Once every open order is younger than the old phase's rounds, it keeps only its last round: phases
  // can overlap in time, so an order created just before the switch may still name it as start round.
  feed.rounds_.push(...path(p2 + 1n, [[390, 400]]));
  await h.sync(350n);
  assert.equal(h.size, 3);
  assert.deepEqual(h.peak(anchor(p1 + 3n, 260n)), { roundId: p1 + 3n, price: 650_00000000n });
  assert.deepEqual(h.peak(anchor(p2 + 1n, 350n)), { roundId: p2 + 2n, price: 390_00000000n });
});

test("ids that go back drop everything held, the old phase too", async () => {
  const p1 = 1n << 64n;
  const feed = new ListFeed(path(p1, [[600, 100]]));
  const h = new FeedHistory(FEED, feed);
  await h.sync(50n);
  feed.rounds_ = [...feed.rounds_, ...path(2n << 64n, [[380, 200], [390, 300]])];
  await h.sync(50n);
  assert.equal(h.size, 3);
  feed.rounds_ = feed.rounds_.slice(0, 2);
  await h.sync(50n);
  assert.equal(h.size, 1, "only the latest round the feed now reports");
  assert.deepEqual(h.peak(anchor(p1 + 1n, 50n)), { roundId: (2n << 64n) + 1n, price: 380_00000000n });
});

// ---------------------------------------------------------------------------------------------
// Executor and loop
// ---------------------------------------------------------------------------------------------

test("the executor calls executeTrailing with the peak round and refuses without one", async () => {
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
      return `0x${"22".repeat(32)}` as Hex;
    }),
  });
  assert.deepEqual(await executor.execute(order(), trailLeg), { status: "failed", why: "no peak round" });
  const o = { ...order(), id: 2n };
  assert.equal((await executor.execute(o, trailLeg, 9n)).status, "executed");
  const call = decodeFunctionData({ abi: veilstopEscrowAbi, data: sent[0] });
  assert.equal(call.functionName, "executeTrailing");
  assert.deepEqual(call.args, [2n, trailLeg.params, zeroHash, 9n]);
});

test("end to end on fakes: an encrypted trailing stop follows the peak and fills once", async () => {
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
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => 1n, log: () => {} });

  // Round 1 (390 at t=100) is the latest when the order lands at t=1000.
  await placeOrder(reader, store, [{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }], { createdAt: 1_000n });
  assert.deepEqual([...(await loop.tick())], [["not-triggered", 1]]);

  reader.push(420_00000000n, 1_100n); // new peak
  reader.push(400_00000000n, 1_200n); // 4.8 percent off the peak
  assert.deepEqual([...(await loop.tick())], [["not-triggered", 1]]);
  assert.equal(sent.length, 0);

  reader.push(398_00000000n, 1_300n); // 5.2 percent off the peak
  await loop.tick();
  assert.equal(sent.length, 1);
  const call = decodeFunctionData({ abi: veilstopEscrowAbi, data: sent[0] });
  assert.equal(call.functionName, "executeTrailing");
  assert.equal(call.args[3], 2n, "peak round 2 at 420");

  await loop.tick();
  assert.equal(sent.length, 1, "fills once");
});

test("the history window follows the oldest open order of any kind", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  const executor = new Executor({ client: {} as never, from: OWNER, escrow: ESCROW, ...fakeSigner(async () => zeroHash) });
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => 1n, log: () => {} });
  for (let i = 0; i < 30; i++) reader.push(390_00000000n, 200n + BigInt(i) * 10n);

  const reads = async (legs: Parameters<typeof placeOrder>[2]) => {
    const r = new FakeReader();
    r.feedRounds = reader.feedRounds;
    r.market = reader.market;
    const b = new OrderBook({ reader: r, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
    const l = new TriggerLoop({ book: b, reader: r, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => 1n, log: () => {} });
    await placeOrder(r, store, legs, { createdAt: 250n });
    await l.tick();
    return r.roundReads;
  };
  const stopReads = await reads([{ kind: 0, triggerPrice: 300_00000000n, slippageBps: 100, trailBps: 0 }]);
  const trailReads = await reads([{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }]);
  assert.ok(stopReads > 0);
  assert.equal(trailReads, stopReads, "a stop-loss and a trailing stop cause the same feed reads");
  void loop;
});
