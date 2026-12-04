// Audit F9-01: a restarted agent walked the order ids from 1, at
// most 500 per tick, so every order created after a pile of cancelled ids was unwatched for
// (ids / 500) ticks. The fix reads the newest ids first and backfills older ids downward.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { KIND_STOP_LOSS, type OrderParams } from "@veilstop/shared";

import { Executor } from "../src/executor.ts";
import { TriggerLoop } from "../src/loop.ts";
import { BACKFILL_PER_SYNC, MAX_NEW_PER_SYNC, MAX_ORDER_DURATION_SEC, OrderBook } from "../src/orderbook.ts";
import { agentKey, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN, v1Key } from "./fixtures.ts";

const POLL_MS = 5_000;
const CAP = Number(MAX_NEW_PER_SYNC);
const STEP = Number(BACKFILL_PER_SYNC);
const STOP: OrderParams = { kind: KIND_STOP_LOSS, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };

/** One order as a create followed by a cancel leaves it on chain (status 3). */
const cancelled = (createdAt = 900n) => ({ owner: OWNER, expiry: 2_000_000_000n, status: 3, buy: false, token: TOKEN, createdAt, amount: 10n ** 16n, commitmentA: `0x${"ab".repeat(32)}` as Hex, commitmentB: `0x${"00".repeat(32)}` as Hex, ...ANCHOR });

async function freshBook(reader: FakeReader, store: MemoryStore) {
  return new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
}

/** A fresh agent process: new book, new executor, new loop, as after any restart. */
async function freshAgent(reader: FakeReader, store: MemoryStore) {
  const clock = { now: Date.UTC(2026, 11, 3, 15, 0, 0) };
  const book = await freshBook(reader, store);
  const sent: Hex[] = [];
  const executor = new Executor({
    client: { simulateContract: async () => ({}) as never, estimateGas: async () => 1n, getTransactionCount: async () => 0, waitForTransactionReceipt: async () => ({ status: "success" }) as never } as never,
    from: OWNER,
    escrow: ESCROW,
    ...fakeSigner(async (tx) => {
      sent.push(tx.data);
      return `0x${"11".repeat(32)}` as Hex;
    }),
  });
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => reader.now, log: () => undefined, nowMs: () => clock.now });
  return { clock, book, loop, sent };
}

/** Records every id the book asks for, in order, one array per getOrders call. */
function recordReads(reader: FakeReader) {
  const calls: bigint[][] = [];
  const real = reader.getOrders.bind(reader);
  reader.getOrders = async (ids: readonly bigint[]) => {
    calls.push([...ids]);
    return real(ids);
  };
  return calls;
}

test("F9-01 fixed: with 50,000 cancelled ids in front, a fresh agent fills the crossed stop on its first tick", async () => {
  const JUNK = 50_000;
  const reader = new FakeReader();
  const store = new MemoryStore();
  for (let i = 0; i < JUNK; i++) reader.orders.push(cancelled());
  const victim = await placeOrder(reader, store, [STOP]);
  assert.equal(victim.id, BigInt(JUNK + 1));
  reader.push(370_00000000n, reader.now + 10n);
  reader.now += 20n;

  for (let restart = 0; restart < 2; restart++) {
    const { clock, loop, sent } = await freshAgent(reader, store);
    let ticks = 0;
    while (sent.length === 0 && ticks < 10) {
      await loop.tick();
      ticks++;
      clock.now += POLL_MS;
    }
    assert.equal(sent.length, 1, "the stop fills");
    assert.equal(ticks, 1, "on the first tick, not after the walk");
    // /status says the agent is not caught up yet, and how far it is.
    const scan = loop.status.scan!;
    assert.equal(scan.caughtUp, false);
    assert.equal(scan.nextOrderId, String(JUNK + 2));
    assert.equal(scan.top, String(JUNK + 2));
    assert.equal(scan.backfillDownTo, String(JUNK + 2 - CAP - STEP));
    assert.doesNotThrow(() => JSON.stringify(loop.status));
  }

  // The backfill then finishes in a bounded number of ticks and reports it.
  const { loop } = await freshAgent(reader, store);
  const total = JUNK + 1;
  const expected = Math.ceil((total - CAP) / STEP);
  let ticks = 0;
  while (!loop.status.scan?.caughtUp && ticks < 1_000) {
    await loop.tick();
    ticks++;
  }
  assert.equal(ticks, expected);
  assert.deepEqual(loop.status.scan, { nextOrderId: String(total + 1), top: String(total + 1), backfillDownTo: null, backfillLeft: "0", caughtUp: true });
});

test("F9-01: new ids are read newest first, and the cap keeps the newest ones", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  for (let i = 0; i < 3_000; i++) reader.orders.push(cancelled());
  const book = await freshBook(reader, store);
  const calls = recordReads(reader);
  await book.sync();
  const first = calls[0];
  // The newest CAP ids, from the top down, then one backfill step below them, also from the top down.
  assert.deepEqual(first.slice(0, CAP), Array.from({ length: CAP }, (_, i) => 3_000n - BigInt(i)));
  assert.deepEqual(first.slice(CAP), Array.from({ length: STEP }, (_, i) => 3_000n - BigInt(CAP) - BigInt(i)));
  assert.equal(book.scan().backfillDownTo, String(3_001 - CAP - STEP));

  // A later jump past the cap: the newest CAP are read, the ids between go to the backfill, which takes
  // them before the older gap because they are newer.
  for (let i = 0; i < 1_200; i++) reader.orders.push(cancelled());
  await book.sync();
  const second = calls[1];
  assert.deepEqual(second.slice(0, CAP), Array.from({ length: CAP }, (_, i) => 4_200n - BigInt(i)));
  assert.deepEqual(second.slice(CAP, CAP + 700), Array.from({ length: 700 }, (_, i) => 3_700n - BigInt(i)));
  // Then what is left of the first gap, ids 500 down to 1.
  assert.deepEqual(second.slice(CAP + 700), Array.from({ length: 500 }, (_, i) => 500n - BigInt(i)));
  assert.equal(book.scan().top, "4201");
  assert.equal(book.scan().caughtUp, true);
});

test("F9-01: the backfill finds an old open order, a step at a time", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const old = await placeOrder(reader, store, [STOP]);
  for (let i = 0; i < 10_000; i++) reader.orders.push(cancelled());
  const book = await freshBook(reader, store);
  const need = Math.ceil((10_001 - CAP) / STEP);
  for (let s = 1; s <= need; s++) {
    await book.sync(reader.now);
    assert.equal(book.open().some((o) => o.id === old.id), s === need, `sync ${s}`);
  }
  assert.equal(book.open()[0].legs.length, 1, "its legs are loaded too");
  assert.equal(book.scan().caughtUp, true);
});

test("F9-01: a failed or short read moves neither the top nor the backfill", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  for (let i = 0; i < 5_000; i++) reader.orders.push(cancelled());
  const book = await freshBook(reader, store);
  const real = reader.getOrders.bind(reader);
  const calls: bigint[][] = [];
  let mode: "ok" | "fail" | "short" = "fail";
  reader.getOrders = async (ids: readonly bigint[]) => {
    calls.push([...ids]);
    if (mode === "fail") throw new Error("multicall timeout");
    if (mode === "short") return (await real(ids)).slice(0, -1);
    return real(ids);
  };

  const before = book.scan();
  await assert.rejects(book.sync(), /multicall timeout/);
  assert.deepEqual({ ...book.scan(), nextOrderId: null }, { ...before, nextOrderId: null });
  mode = "short";
  await assert.rejects(book.sync(), /returned 2499 orders for 2500 ids/);
  assert.equal(book.scan().top, "1");
  assert.equal(book.scan().backfillDownTo, null);
  assert.deepEqual(calls[1], calls[0], "the same ids are asked again");

  mode = "ok";
  await book.sync();
  const moved = book.scan();
  assert.equal(moved.top, "5001");
  assert.equal(moved.backfillDownTo, String(5_001 - CAP - STEP));

  // A failed backfill step leaves the backfill where it was, and asks the same ids again.
  reader.orders.push(cancelled());
  mode = "fail";
  await assert.rejects(book.sync(), /multicall timeout/);
  mode = "short";
  await assert.rejects(book.sync());
  assert.deepEqual(book.scan(), { ...moved, nextOrderId: "5002" });
  assert.deepEqual(calls[calls.length - 1], calls[calls.length - 2]);
  mode = "ok";
  await book.sync();
  assert.deepEqual(calls[calls.length - 1], calls[calls.length - 2]);
  assert.equal(book.scan().top, "5002");
  assert.equal(book.scan().backfillDownTo, String(5_001 - CAP - 2 * STEP));
});

test("F9-01: no id is ever skipped, whatever the jumps and failures", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const book = await freshBook(reader, store);
  const real = reader.getOrders.bind(reader);
  const seen = new Set<bigint>();
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed % n;
  };
  let fail = false;
  reader.getOrders = async (ids: readonly bigint[]) => {
    if (fail) throw new Error("down");
    const out = await real(ids);
    for (const id of ids) seen.add(id);
    return out;
  };
  for (let round = 0; round < 60; round++) {
    const grow = [0, 3, 499, 501, 1_700, 4_000][rand(6)];
    for (let i = 0; i < grow; i++) reader.orders.push(cancelled());
    fail = rand(4) === 0;
    await book.sync().catch(() => undefined);
  }
  fail = false;
  let guard = 0;
  while (!book.scan().caughtUp && guard++ < 1_000) await book.sync();
  const total = reader.orders.length;
  assert.ok(total > 10_000, `${total} ids`);
  assert.equal(seen.size, total, "every id was read");
  for (let id = 1n; id <= BigInt(total); id++) assert.ok(seen.has(id), `id ${id}`);
});

test("F9-01: the backfill stops at an order older than the longest order duration, and only then", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const NOW = 100_000_000n;
  reader.now = NOW;
  // 6,000 orders created more than a year ago, then 4,000 recent ones, then an open recent order.
  for (let i = 0; i < 6_000; i++) reader.orders.push(cancelled(NOW - MAX_ORDER_DURATION_SEC - 1_000n + BigInt(i) / 10n));
  for (let i = 0; i < 4_000; i++) reader.orders.push(cancelled(NOW - 1_000n));
  await placeOrder(reader, store, [STOP], { expiry: NOW + 1_000n, createdAt: NOW - 10n });

  const book = await freshBook(reader, store);
  const calls = recordReads(reader);
  let syncs = 0;
  while (!book.scan().caughtUp && syncs < 100) {
    await book.sync(NOW);
    syncs++;
  }
  const lowest = calls.flat().reduce((a, b) => (b < a ? b : a));
  // The second sync reads ids 7,501 down to 5,502, which holds the newest too old order (6,000), and
  // nothing below that step is read.
  assert.equal(syncs, 2);
  assert.equal(lowest, BigInt(10_001 - CAP - 2 * STEP + 1));
  assert.ok(lowest > 1n);
  assert.equal(book.open().length, 1);

  // Without chain time the backfill cannot tell, so it walks to id 1.
  const plain = await freshBook(reader, store);
  const plainCalls = recordReads(reader);
  while (!plain.scan().caughtUp) await plain.sync();
  assert.equal(plainCalls.flat().reduce((a, b) => (b < a ? b : a)), 1n);
});
