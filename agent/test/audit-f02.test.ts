// Regression for F-02 of the external review of 2026-11-30 (was audits/poc/f02-keyless-orders-stall-the-book.test.ts).
// Real OrderBook, TriggerLoop and Executor, fake chain and store. Each store call advances a fake clock by
// 100 ms, a plain figure for one PostgREST round trip. The tests assert the fixed behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, keccak256, toHex, zeroHash, type Address, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { Executor } from "../src/executor.ts";
import { KEY_MISSES_BEFORE_SLOW, MAX_NEW_PER_SYNC, OrderBook } from "../src/orderbook.ts";
import { TriggerLoop } from "../src/loop.ts";
import { agentKey, v1Key, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN } from "./fixtures.ts";

const JUNK = 1_500;
const LOOKUP_MS = 100;
const POLL_MS = 5_000;
const HOUR_MS = 3_600_000;
const CHAIN_NOW = 1_000n;
const VICTIM_LEG = { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };

async function world() {
  const reader = new FakeReader();
  const state = { clock: 0, inFlight: 0, maxInFlight: 0, singleGets: 0, asked: new Map<string, number>(), events: [] as string[] };

  class SlowStore extends MemoryStore {
    override async byCommitments(chainId: number, escrow: Address, commitments: readonly Hex[]) {
      state.singleGets++;
      return super.byCommitments(chainId, escrow, commitments);
    }
    override async byCommitmentsBatch(chainId: number, escrow: Address, commitments: readonly Hex[]) {
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      state.events.push("lookup");
      for (const c of commitments) state.asked.set(c, (state.asked.get(c) ?? 0) + 1);
      await Promise.resolve();
      state.clock += LOOKUP_MS;
      this.batchReads++;
      const rows = this.rows.filter((r) => r.chainId === chainId && r.escrow === escrow && commitments.includes(r.commitment.toLowerCase() as Hex));
      state.inFlight--;
      return rows;
    }
  }
  const store = new SlowStore();
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey), now: () => state.clock });
  const filled: number[] = [];
  const signer = fakeSigner(async (tx) => {
    const id = decodeFunctionData({ abi: veilstopEscrowAbi, data: tx.data }).args![0] as bigint;
    reader.orders[Number(id) - 1].status = 2;
    filled.push(state.clock);
    state.events.push("fill");
    return `0x${"11".repeat(32)}` as Hex;
  });
  const executor = new Executor({
    client: {
      simulateContract: async () => ({}) as never,
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: "success" }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => state.clock,
    ...signer,
  });
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => CHAIN_NOW, nowMs: () => state.clock, log: () => {} });
  const junk = (n: number, expiry: bigint) => {
    for (let i = 0; i < n; i++) {
      reader.orders.push({ owner: OWNER, expiry, status: 1, buy: false, token: TOKEN, createdAt: 400n, ...ANCHOR, amount: 1n, commitmentA: keccak256(toHex(reader.orders.length)), commitmentB: zeroHash });
    }
  };
  return { reader, store, state, book, loop, filled, junk };
}

test("F-02 fixed: expired keyless orders are dropped without a lookup and the stop behind them fills on discovery", async () => {
  const w = await world();
  // The attacker: createOrder with a random commitment, one wei, and an expiry that has already passed.
  w.junk(JUNK, CHAIN_NOW - 500n);
  const victim = await placeOrder(w.reader, w.store, [VICTIM_LEG], { amount: 5n * 10n ** 18n });
  w.reader.market.feedPrice = 379_00000000n;

  let ticks = 0;
  while (w.filled.length === 0 && ticks < 20) {
    await w.loop.tick();
    ticks++;
    if (w.filled.length === 0) w.state.clock += POLL_MS;
  }
  // Discovery still reads MAX_NEW_PER_SYNC ids per tick, but nothing else waits on the junk.
  assert.equal(ticks, Math.ceil((JUNK + 1) / Number(MAX_NEW_PER_SYNC)));
  assert.ok(w.filled[0] <= ticks * POLL_MS, `filled after ${w.filled[0]} ms`);
  assert.equal(w.state.singleGets, 0, "no lookup per order");
  assert.equal(w.store.batchReads, 1, "one batched lookup, for the victim");
  assert.equal(w.state.asked.size, 1, "no expired order is ever looked up");
  assert.equal(w.reader.orders[Number(victim.id) - 1].status, 2);
  assert.equal(w.book.open().length, 0, "expired orders are not tracked");
  assert.equal(w.book.expired, JUNK);
});

test("F-02 fixed: missing legs are looked up in one batched call per sync, after the fills, and hourly after a few misses", async () => {
  const w = await world();
  // The victim's stop is discovered first, with its legs. Then 1,500 keyless orders that have not expired.
  const victim = await placeOrder(w.reader, w.store, [VICTIM_LEG], { amount: 5n * 10n ** 18n });
  w.junk(JUNK, 2_000_000_000n);

  const tickCalls: number[] = [];
  for (let i = 0; i < 4; i++) {
    const before = w.store.batchReads;
    await w.loop.tick();
    tickCalls.push(w.store.batchReads - before);
    w.state.clock += POLL_MS;
  }
  assert.ok(tickCalls.every((n) => n <= 1), `store calls per tick ${tickCalls}`);
  assert.equal(w.book.open().length, JUNK + 1);

  // A new keyless order makes a lookup due, then the price crosses the stop. The fill comes first.
  w.junk(1, 2_000_000_000n);
  w.reader.market.feedPrice = 379_00000000n;
  w.state.events.length = 0;
  await w.loop.tick();
  assert.deepEqual(w.state.events, ["fill", "lookup"], "the order with legs never waits for the store");
  assert.equal(w.reader.orders[Number(victim.id) - 1].status, 2);
  w.state.clock += POLL_MS;

  // Each keyless order gives up quickly: after a few misses it is looked up about once an hour.
  for (let t = w.state.clock; w.state.clock < t + 10 * 60_000; ) {
    await w.loop.tick();
    w.state.clock += POLL_MS;
  }
  w.state.asked.clear();
  const start = w.state.clock;
  const callsAtStart = w.store.batchReads;
  let longestTick = 0;
  while (w.state.clock < start + 4 * HOUR_MS) {
    const before = w.state.clock;
    await w.loop.tick();
    longestTick = Math.max(longestTick, w.state.clock - before);
    w.state.clock += POLL_MS;
  }
  const perCommitment = Math.max(...w.state.asked.values());
  const callsPerHour = (w.store.batchReads - callsAtStart) / 4;
  assert.ok(perCommitment <= 5, `one commitment was looked up ${perCommitment} times in four hours`);
  assert.ok(callsPerHour <= 10, `${callsPerHour} store calls an hour`);
  assert.ok(longestTick <= LOOKUP_MS, `longest tick ${longestTick} ms`);
  assert.equal(w.state.maxInFlight, 1, "lookups never overlap");
  assert.equal(w.state.singleGets, 0);
  assert.ok(KEY_MISSES_BEFORE_SLOW <= 5);
});
