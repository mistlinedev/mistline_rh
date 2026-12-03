// Regressions for V6-01, V6-02, V6-03 and V6-05 of the external review of 2026-12-02, turned from the
// review's proofs of concept. The phase tests use a reader that behaves like a Chainlink
// AggregatorProxy: getRoundData routes by the phase bits of the round id to that phase's aggregator
// and returns whatever round it holds, also rounds published before the proxy pointed at it.
import { test } from "node:test";
import assert from "node:assert/strict";

import { decide, type LegSecret, type MarketView, type TrackedOrder } from "../src/decide.ts";
import { Executor } from "../src/executor.ts";
import { FeedHistory, type FeedReader, type PeakAnchor, type Round } from "../src/feed-history.ts";
import { TriggerLoop } from "../src/loop.ts";
import { OrderBook } from "../src/orderbook.ts";
import { agentKey, v1Key, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

const FEED = "0xca85975c8bcaab1d4d76263efc1bbdb03c6c1e46" as const;
const ZERO32 = `0x${"00".repeat(32)}` as const;
const USD = 10n ** 8n;
const MASK = (1n << 64n) - 1n;
const id = (phase: bigint, round: number) => (phase << 64n) + BigInt(round);

/** A Chainlink feed proxy as the agent's reader sees it. */
class ProxyFeed implements FeedReader {
  /** The aggregator of each phase: its rounds 1, 2, 3 and so on as [price in USD, publish time]. */
  phases = new Map<bigint, Array<[number, number]>>();
  current = 1n;
  round(roundId: bigint): Round | undefined {
    const point = this.phases.get(roundId >> 64n)?.[Number(roundId & MASK) - 1];
    return point ? { roundId, answer: BigInt(point[0]) * USD, updatedAt: BigInt(point[1]) } : undefined;
  }
  async latestRound(): Promise<Round> {
    return this.round(id(this.current, this.phases.get(this.current)!.length))!;
  }
  async rounds(_feed: string, ids: readonly bigint[]): Promise<(Round | undefined)[]> {
    return ids.map((roundId) => this.round(roundId));
  }
}

const trailLeg: LegSecret = { commitment: ZERO32, params: { kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }, salt: ZERO32 };
const order = (anchor: PeakAnchor): TrackedOrder => ({
  id: 2n,
  owner: OWNER,
  buy: false,
  token: TOKEN,
  amount: 10n ** 18n,
  expiry: 2_000_000_000n,
  maxSlippageBps: 500,
  commitmentA: ZERO32,
  commitmentB: ZERO32,
  legs: [trailLeg],
  ...anchor,
});
const market = (price: number): MarketView => ({ enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true, feedPrice: BigInt(price) * USD });

/** Same feed proxy as the review: the next aggregator reported from t=1800, before the switch at t=5000. */
function upgradedFeed(): ProxyFeed {
  const feed = new ProxyFeed();
  feed.phases.set(1n, [[500, 1_000], [500, 2_000], [400, 3_000], [400, 4_000]]);
  feed.phases.set(2n, [[500, 1_800], [500, 2_000], [400, 3_000], [400, 4_000]]);
  return feed;
}

test("V6-01: after a phase change a round of the new phase published before the order is not its peak", async () => {
  const feed = upgradedFeed();
  const OLDEST = 1_500n;
  // A 5 percent trailing stop created at t=3500 at 400, start round phase 1 round 3.
  const bob: PeakAnchor = { createdAt: 3_500n, startFeed: FEED, startRound: id(1n, 3) };
  const history = new FeedHistory(FEED, feed);
  await history.sync(OLDEST);
  assert.deepEqual(history.peak(bob), { roundId: id(1n, 3), price: 400n * USD });

  feed.phases.get(2n)!.push([390, 5_000]);
  feed.current = 2n;
  await history.sync(OLDEST);

  // The 500 print of phase 2 round 1 (t=1800) does not count. The peak stays 400, and 390 is 2.5
  // percent below it, so the trail is not met.
  const peak = history.peak(bob);
  assert.deepEqual(peak, { roundId: id(1n, 3), price: 400n * USD });
  assert.deepEqual(history.peak(bob), history.peakLinear(bob));
  assert.deepEqual(decide(order(bob), market(390), 5_000n, true, peak), { action: "wait", reason: "not-triggered" });

  // A new high in phase 2 after the order counts, and the fall from it fires.
  feed.phases.get(2n)!.push([450, 6_000], [420, 7_000]);
  await history.sync(OLDEST);
  const high = history.peak(bob);
  assert.deepEqual(high, { roundId: id(2n, 6), price: 450n * USD });
  assert.deepEqual(decide(order(bob), market(420), 7_000n, true, high), { action: "execute", leg: trailLeg, peakRoundId: id(2n, 6) });
});

test("V6-01: after a restart past a phase change only rounds of the new phase published after the order count", async () => {
  const feed = upgradedFeed();
  feed.phases.get(2n)!.push([390, 5_000]);
  feed.current = 2n;
  const bob: PeakAnchor = { createdAt: 3_500n, startFeed: FEED, startRound: id(1n, 3) };
  const fresh = new FeedHistory(FEED, feed);
  await fresh.sync(1_500n);
  assert.deepEqual(fresh.peak(bob), { roundId: id(2n, 4), price: 400n * USD }, "phase 2 round 4, t=4000, after the order");
  assert.deepEqual(fresh.peak(bob), fresh.peakLinear(bob));
});

test("V6-02: a trailing stop from before a phase change fires when the new aggregator is older than the oldest order", async () => {
  const feed = new ProxyFeed();
  feed.phases.set(1n, [[400, 9_000], [400, 10_000]]);
  // The next aggregator has reported every 10 seconds since t=0, 1,001 rounds before the switch.
  const next: Array<[number, number]> = [];
  for (let at = 0; at <= 10_000; at += 10) next.push([400, at]);
  feed.phases.set(2n, next);

  const OLDEST = 9_500n;
  const bob: PeakAnchor = { createdAt: 10_500n, startFeed: FEED, startRound: id(1n, 2) };
  const history = new FeedHistory(FEED, feed);
  await history.sync(OLDEST);
  assert.deepEqual(history.peak(bob), { roundId: id(1n, 2), price: 400n * USD });

  // t=11000: the phase changes and the price runs to 440, then falls to 300.
  next.push([440, 11_000]);
  feed.current = 2n;
  await history.sync(OLDEST);
  assert.deepEqual(history.peak(bob), { roundId: id(2n, 1_002), price: 440n * USD }, "not loading");

  next.push([300, 12_000]);
  await history.sync(OLDEST);
  const decision = decide(order(bob), market(300), 12_000n, true, history.peak(bob));
  assert.deepEqual(decision, { action: "execute", leg: trailLeg, peakRoundId: id(2n, 1_002) });
  // The old phase is still held for orders of that phase, after the prune of the current phase.
  for (let i = 0; i < 5; i++) await history.sync(OLDEST);
  assert.deepEqual(history.peak({ ...bob, createdAt: 10_000n }), { roundId: id(2n, 1_002), price: 440n * USD });
  assert.deepEqual(history.peak(bob), history.peakLinear(bob));

  // After a restart as well.
  const restarted = new FeedHistory(FEED, feed);
  await restarted.sync(OLDEST);
  assert.deepEqual(restarted.peak(bob), { roundId: id(2n, 1_002), price: 440n * USD });

  // And orders created after the change.
  const late: PeakAnchor = { createdAt: 11_500n, startFeed: FEED, startRound: id(2n, 1_002) };
  assert.deepEqual(history.peak(late), { roundId: id(2n, 1_002), price: 440n * USD });
});

test("a forward gap larger than the read limit starts the phase over and the walk back refills it", async () => {
  const feed = new ProxyFeed();
  const rounds: Array<[number, number]> = [[400, 100]];
  feed.phases.set(1n, rounds);
  const history = new FeedHistory(FEED, feed, { batch: 5, maxBackfillPerSync: 10 });
  await history.sync(50n);
  for (let i = 1; i <= 40; i++) rounds.push([i === 3 ? 480 : 400, 100 + i * 10]);
  await history.sync(50n);
  assert.ok(history.size <= 11, `one sync read at most the limit, holds ${history.size}`);
  const anchor: PeakAnchor = { createdAt: 100n, startFeed: FEED, startRound: id(1n, 1) };
  assert.equal(history.peak(anchor), "loading");
  for (let i = 0; i < 5; i++) await history.sync(50n);
  assert.deepEqual(history.peak(anchor), { roundId: id(1n, 4), price: 480n * USD });
});

const AMZN = "0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02";

/** Two markets on one escrow. The AMZN marketStatus read can be made to fail. */
class TwoMarketReader extends FakeReader {
  amznReadFails = true;
  override async marketStatus(token?: string) {
    if (token === AMZN && this.amznReadFails) throw new Error("HTTP request failed. Status: 429");
    return super.marketStatus();
  }
}

async function harness<R extends FakeReader>(reader: R, tokens: readonly string[]) {
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  const sent: string[] = [];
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
      return `0x${"11".repeat(32)}`;
    }),
  });
  const logs: string[] = [];
  const loop = new TriggerLoop({ book, reader, executor, tokens: tokens as never, sessionOpen: () => true, nowSec: async () => 1n, log: (line) => logs.push(line) });
  return { store, sent, logs, loop };
}

for (const tokens of [[TOKEN, AMZN], [AMZN, TOKEN]]) {
  test(`V6-03: a failing marketStatus read on AMZN does not hold back a crossed TSLA stop (markets ${tokens[0] === TOKEN ? "TSLA, AMZN" : "AMZN, TSLA"})`, async () => {
    const reader = new TwoMarketReader();
    const { store, sent, logs, loop } = await harness(reader, tokens);
    await placeOrder(reader, store, [{ kind: 0, triggerPrice: 395_00000000n, slippageBps: 100, trailBps: 0 }]);
    await loop.tick();
    assert.equal(sent.length, 1, "filled in the first tick");
    assert.equal(loop.status.lastError, null);
    assert.equal(logs.filter((line) => line.startsWith("Tick failed")).length, 0);
    assert.ok(logs.some((line) => line.startsWith(`Market status for ${AMZN.toLowerCase()} failed`)));
  });
}

/** A reader whose next latestRoundData call can be made to fail once, like a single 429 from the RPC. */
class FlakyReader extends FakeReader {
  failNextLatest = false;
  override async latestRound() {
    if (this.failNextLatest) {
      this.failNextLatest = false;
      throw new Error("HTTP request failed. Status: 429");
    }
    return super.latestRound();
  }
}

test("V6-05: one failed feed read keeps the round history and a crossed trailing stop fills in that tick", async () => {
  const reader = new FlakyReader();
  for (let i = 0; i < 5_999; i++) reader.push(390_00000000n, 110n + BigInt(i) * 10n);
  const { store, sent, logs, loop } = await harness(reader, [TOKEN]);
  await placeOrder(reader, store, [{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }], { createdAt: 125n });

  for (let ticks = 1; ; ticks++) {
    const waits = await loop.tick();
    if (!waits.has("history-loading") && !waits.has("no-keys")) break;
    assert.ok(ticks < 20);
  }
  reader.push(420_00000000n, 70_000n);
  assert.deepEqual([...(await loop.tick())], [["not-triggered", 1]]);

  // The price falls 5.2 percent below the high, and in the same tick one latestRoundData call fails.
  reader.push(398_00000000n, 70_100n);
  reader.failNextLatest = true;
  const before = reader.roundReads;
  await loop.tick();
  assert.equal(logs.filter((line) => line.startsWith("Feed history for")).length, 1);
  assert.equal(sent.length, 1, "the history held the 420 peak, so the stop fills in the tick of the failed read");
  assert.ok(reader.roundReads - before <= 2, `no reload, ${reader.roundReads - before} rounds read`);
});
