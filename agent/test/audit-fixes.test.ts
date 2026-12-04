import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash, type Address, type Hex } from "viem";

import { Executor } from "../src/executor.ts";
import { FeedHistory, type FeedReader, type Round } from "../src/feed-history.ts";
import { TriggerLoop } from "../src/loop.ts";
import { BACKFILL_PER_SYNC, MAX_NEW_PER_SYNC, OrderBook } from "../src/orderbook.ts";
import { agentKey, v1Key, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

// Regressions for the internal audit of 2026-11-29. The audit probes behind them (notes/audit-2026-11-29/probes,
// git-ignored) showed each problem on the code before the fix.

const STOP = { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };
const okClient = { simulateContract: async () => ({}), estimateGas: async () => 1n, getTransactionCount: async () => 0, waitForTransactionReceipt: async () => ({ status: "success" }) };

async function setup() {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
  return { reader, store, book };
}

test("a failed getOrders read does not skip the new orders it was reading", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [STOP]);
  const real = reader.getOrders.bind(reader);
  let fail = true;
  reader.getOrders = async (ids: readonly bigint[]) => {
    if (fail) {
      fail = false;
      throw new Error("multicall timeout");
    }
    return real(ids);
  };
  await assert.rejects(book.sync(), /multicall timeout/);
  await book.sync();
  assert.equal(book.open().length, 1);
});

test("a short getOrders answer is refused and the ids are read again", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [STOP]);
  const real = reader.getOrders.bind(reader);
  let short = true;
  reader.getOrders = async (ids: readonly bigint[]) => (short ? ((short = false), []) : real(ids));
  await assert.rejects(book.sync(), /returned 0 orders for 1 ids/);
  await book.sync();
  assert.equal(book.open().length, 1);
});

test("an inflated nextOrderId is read in bounded steps and consumes no id (audit F10-07)", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [STOP]);
  const realNext = reader.nextOrderId.bind(reader);
  const realOrders = reader.getOrders.bind(reader);
  reader.nextOrderId = async () => 3_000_000n;
  const asked: number[] = [];
  reader.getOrders = async (ids: readonly bigint[]) => {
    asked.push(ids.length);
    return ids.map(() => ({ owner: OWNER, expiry: 0n, status: 0, buy: false, token: TOKEN, createdAt: 0n, ...ANCHOR, amount: 0n, commitmentA: zeroHash, commitmentB: zeroHash }));
  };
  // Ids below nextOrderId that read as never written mean the reads disagree: the sync stops, one bounded read each.
  await assert.rejects(book.sync(), /reads disagree/);
  await assert.rejects(book.sync(), /reads disagree/);
  assert.deepEqual(asked, [Number(MAX_NEW_PER_SYNC + BACKFILL_PER_SYNC), Number(MAX_NEW_PER_SYNC + BACKFILL_PER_SYNC)]);
  // Once the RPC answers consistently again, the real order is still found: nothing was skipped.
  reader.nextOrderId = realNext;
  reader.getOrders = realOrders;
  await book.sync();
  assert.equal(book.open().length, 1);
});

function loopWith(reader: FakeReader, book: OrderBook, tokens: Address[], logs: string[]) {
  let sent = 0;
  const executor = new Executor({
    client: okClient as never,
    from: OWNER,
    escrow: ESCROW,
    ...fakeSigner(async () => {
      sent++;
      reader.orders[0].status = 2;
      return `0x${"11".repeat(32)}` as Hex;
    }),
  });
  const loop = new TriggerLoop({ book, reader, executor, tokens, sessionOpen: () => true, nowSec: async () => 1n, log: (l: string) => logs.push(l) });
  return { loop, sent: () => sent };
}

test("a broken feed on one market does not stop a crossed stop on another", async () => {
  const { reader, store, book } = await setup();
  const OTHER = "0x2222222222222222222222222222222222222222" as Address;
  const feedOf = reader.marketFeed.bind(reader);
  const latest = reader.latestRound.bind(reader);
  const patch = reader as unknown as { marketFeed: (t: Address) => Promise<Address>; latestRound: (feed: Address) => Promise<Round> };
  patch.marketFeed = async (t: Address) => (t.toLowerCase() === OTHER ? ("0x0000000000000000000000000000000000000bad" as Address) : feedOf());
  patch.latestRound = async (feed: Address) => {
    if (feed.endsWith("bad")) throw new Error("execution reverted");
    return latest();
  };
  // An open order on the broken market makes the agent read its feed.
  await placeOrder(reader, store, [STOP]);
  reader.orders.push({ ...reader.orders[0], token: OTHER });
  reader.market.feedPrice = 370_00000000n;
  const logs: string[] = [];
  const { loop, sent } = loopWith(reader, book, [TOKEN, OTHER], logs);
  await loop.tick();
  assert.equal(sent(), 1);
  assert.ok(logs.some((l) => /Feed history for 0x2222.* failed: execution reverted/.test(l)));
  assert.ok(!logs.some((l) => l.startsWith("Tick failed")));
});

test("a store outage does not stop an order whose legs are already loaded", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [STOP]);
  const logs: string[] = [];
  const { loop, sent } = loopWith(reader, book, [TOKEN], logs);
  await loop.tick();
  reader.orders.push({ ...reader.orders[0], status: 1, commitmentA: `0x${"ab".repeat(32)}` as Hex, commitmentB: zeroHash });
  store.byCommitmentsBatch = async () => {
    throw new Error("Supabase select failed with HTTP 503");
  };
  reader.market.feedPrice = 370_00000000n;
  await loop.tick();
  assert.equal(sent(), 1);
  assert.ok(!logs.some((l) => l.startsWith("Tick failed")));
});

test("a missing ciphertext is looked up with a growing wait", async () => {
  let now = 0;
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey), keyRetryMs: 1_000, now: () => now });
  await placeOrder(reader, store, [STOP]);
  reader.orders[0].commitmentA = `0x${"cd".repeat(32)}` as Hex;
  let lookups = 0;
  store.byCommitmentsBatch = async () => (lookups++, []);
  for (let t = 0; t <= 10_000; t += 500) {
    now = t;
    await book.sync();
  }
  // Waits of 1, 2, 4 and 8 seconds: lookups at 0, 1, 3 and 7 seconds.
  assert.equal(lookups, 4);
});

test("a receipt timeout makes the next send ask the chain for the nonce again", async () => {
  let chainNonce = 0;
  let t = 0;
  const nonces: number[] = [];
  let drop = true;
  const ex = new Executor({
    client: {
      simulateContract: async () => ({}),
      estimateGas: async () => 1n,
      getTransactionCount: async () => chainNonce,
      waitForTransactionReceipt: async () => {
        if (drop) {
          drop = false;
          throw Object.assign(new Error("timeout"), { name: "WaitForTransactionReceiptTimeoutError" });
        }
        chainNonce++;
        return { status: "success" };
      },
    } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => t,
    ...fakeSigner(async (tx: { nonce: number }) => {
      nonces.push(tx.nonce);
      return `0x${tx.nonce.toString(16).padStart(64, "0")}` as Hex;
    }),
  });
  const leg = { commitment: zeroHash, params: STOP, salt: zeroHash };
  for (let i = 0; i < 3; i++) {
    t += 3_600_000;
    await ex.execute({ id: BigInt(i + 1) } as never, leg as never);
  }
  assert.deepEqual(nonces, [0, 0, 1], "the dropped nonce is used again");
});

class ListFeed implements FeedReader {
  readonly list: Round[];
  constructor(list: Round[]) {
    this.list = list;
  }
  async latestRound() {
    return this.list[this.list.length - 1];
  }
  async rounds(_feed: Address, ids: readonly bigint[]) {
    return ids.map((id) => this.list.find((r) => r.roundId === id));
  }
}

const FEED_ADDR = "0x00000000000000000000000000000000000000fe" as Address;
const OTHER_FEED_ADDR = "0x00000000000000000000000000000000000000fd" as Address;

test("the indexed peak matches the linear rule on random feeds with shared seconds", async () => {
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  for (let run = 0; run < 40; run++) {
    const list: Round[] = [];
    let at = 1_000n;
    for (let i = 1; i <= 60; i++) {
      at += BigInt(rand(3)); // 0 means the same second as the previous round
      list.push({ roundId: BigInt(i), answer: BigInt(300 + rand(50)), updatedAt: at });
    }
    const h = new FeedHistory(FEED_ADDR, new ListFeed(list));
    await h.sync(0n);
    for (let s = 1n; s <= 60n; s++) {
      const order = { createdAt: 0n, startFeed: FEED_ADDR, startRound: s };
      assert.deepEqual(h.peak(order), h.peakLinear(order), `run ${run} startRound ${s}`);
    }
    for (let c = 995n; c <= at + 2n; c++) {
      const order = { createdAt: c, startFeed: OTHER_FEED_ADDR, startRound: 1n };
      assert.deepEqual(h.peak(order), h.peakLinear(order), `run ${run} other feed, createdAt ${c}`);
    }
  }
});

test("a round sharing the creation second counts by id on the start feed and not at all on another feed", async () => {
  const list: Round[] = [
    { roundId: 1n, answer: 420n, updatedAt: 100n },
    { roundId: 2n, answer: 388n, updatedAt: 200n },
  ];
  const h = new FeedHistory(FEED_ADDR, new ListFeed(list));
  await h.sync(0n);
  assert.deepEqual(h.peak({ createdAt: 200n, startFeed: FEED_ADDR, startRound: 2n }), { roundId: 2n, price: 388n });
  assert.deepEqual(h.peak({ createdAt: 200n, startFeed: FEED_ADDR, startRound: 1n }), { roundId: 1n, price: 420n }, "round 2 landed after the order");
  assert.equal(h.peak({ createdAt: 200n, startFeed: OTHER_FEED_ADDR, startRound: 1n }), null);
  assert.deepEqual(h.peak({ createdAt: 199n, startFeed: OTHER_FEED_ADDR, startRound: 1n }), { roundId: 2n, price: 388n });
});

test("rounds before the oldest open order are dropped, the one still latest at creation stays", async () => {
  const list: Round[] = [];
  for (let i = 1; i <= 100; i++) list.push({ roundId: BigInt(i), answer: 300n + BigInt(i % 7), updatedAt: BigInt(i * 60) });
  const h = new FeedHistory(FEED_ADDR, new ListFeed(list));
  await h.sync(60n);
  assert.equal(h.size, 100);
  await h.sync(5_000n); // round 83 (4980) was the latest at 5000
  assert.equal(h.size, 18);
  const order = { createdAt: 5_000n, startFeed: FEED_ADDR, startRound: 83n };
  assert.notEqual(h.peak(order), "loading");
  assert.deepEqual(h.peak(order), h.peakLinear(order));
});
