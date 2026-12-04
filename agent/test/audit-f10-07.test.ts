// Audit F10-07 regression tests: when the order read
// is answered from an older state than nextOrderId, the sync stops instead of moving past the unwritten
// ids, so the skipped stop is read on the next consistent tick and fills, and a too high nextOrderId
// answer no longer blinds the agent to later orders.

import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroAddress, zeroHash, type Hex } from "viem";
import { KIND_STOP_LOSS, type OrderParams } from "@veilstop/shared";

import { Executor } from "../src/executor.ts";
import { TriggerLoop } from "../src/loop.ts";
import type { EscrowOrder } from "../src/orderbook.ts";
import { OrderBook } from "../src/orderbook.ts";
import { agentKey, ANCHOR, CHAIN_ID, ESCROW, FakeReader, fakeSigner, MemoryStore, OWNER, placeOrder, TOKEN, v1Key } from "./fixtures.ts";

const POLL_MS = 5_000;
const STOP: OrderParams = { kind: KIND_STOP_LOSS, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };
const cancelled = () => ({ owner: OWNER, expiry: 2_000_000_000n, status: 3, buy: false, token: TOKEN, createdAt: 900n, amount: 10n ** 16n, commitmentA: `0x${"ab".repeat(32)}` as Hex, commitmentB: zeroHash, ...ANCHOR });
/** What VeilstopEscrow.getOrder returns for an id that is not written yet. */
const ZERO_ORDER: EscrowOrder = { owner: zeroAddress, expiry: 0n, status: 0, buy: false, token: zeroAddress, createdAt: 0n, maxSlippageBps: 0, startFeed: zeroAddress, startRound: 0n, amount: 0n, commitmentA: zeroHash, commitmentB: zeroHash };

/** A reader whose getOrders can be answered from an older state, and whose nextOrderId can be too high. */
class RacyReader extends FakeReader {
  /** getOrders sees only this many orders, undefined for all of them. */
  getOrdersSees: number | undefined;
  /** Added to the next nextOrderId answer only. */
  nextOrderIdAheadOnce = 0n;
  override async nextOrderId() {
    const ahead = this.nextOrderIdAheadOnce;
    this.nextOrderIdAheadOnce = 0n;
    return BigInt(this.orders.length + 1) + ahead;
  }
  override async getOrders(ids: readonly bigint[]) {
    const sees = this.getOrdersSees ?? this.orders.length;
    return ids.map((id) => (Number(id) <= sees && this.orders[Number(id) - 1] ? { ...this.orders[Number(id) - 1] } : { ...ZERO_ORDER }));
  }
}

async function freshAgent(reader: FakeReader, store: MemoryStore) {
  const clock = { now: Date.UTC(2026, 11, 4, 15, 0, 0) };
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey) });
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

async function run(lagOneTick: boolean) {
  const reader = new RacyReader();
  const store = new MemoryStore();
  for (let i = 0; i < 3; i++) reader.orders.push(cancelled());
  const { clock, book, loop, sent } = await freshAgent(reader, store);
  await loop.tick();
  assert.equal(loop.status.scan?.caughtUp, true);

  // A user creates a stop. On the agent's next tick nextOrderId already counts it, and the multicall
  // is answered by a backend one block behind (only when lagOneTick).
  const victim = await placeOrder(reader, store, [STOP]);
  assert.equal(victim.id, 4n);
  if (lagOneTick) reader.getOrdersSees = 3;
  clock.now += POLL_MS;
  await loop.tick();
  reader.getOrdersSees = undefined; // every backend has the block from here on

  // The stop crosses. Twenty more ticks on a fully consistent RPC.
  reader.push(370_00000000n, reader.now + 10n);
  reader.now += 20n;
  for (let i = 0; i < 20; i++) {
    clock.now += POLL_MS;
    await loop.tick();
  }
  return { sent, open: book.open().map((o) => o.id), status: loop.status };
}

test("control: with consistent reads the crossed stop still fills", async () => {
  const { sent, status } = await run(false);
  assert.equal(sent.length, 1);
  assert.equal(status.lastError, null);
});

test("fixed: one tick with getOrders one block behind nextOrderId, the stop is read on the next tick and fills", async () => {
  const { sent, status } = await run(true);
  assert.equal(sent.length, 1, "the crossed stop is executed");
  assert.equal(status.lastError, null, "the one failed tick is over");
  assert.equal(status.scan?.caughtUp, true);
});

test("fixed: the lagging tick is visible as an error and moves no scan position", async () => {
  const reader = new RacyReader();
  const store = new MemoryStore();
  for (let i = 0; i < 3; i++) reader.orders.push(cancelled());
  const { clock, loop } = await freshAgent(reader, store);
  await loop.tick();
  await placeOrder(reader, store, [STOP]);
  reader.getOrdersSees = 3;
  clock.now += POLL_MS;
  await loop.tick();
  assert.match(String(loop.status.lastError), /unwritten orders below nextOrderId 5 \(lowest id 4\)/);
  assert.deepEqual(loop.status.scan, { nextOrderId: "5", top: "4", backfillDownTo: null, backfillLeft: "0", caughtUp: false });
});

test("fixed: one nextOrderId answer that is 5,000 too high costs one tick, and the next order is found and fills", async () => {
  const reader = new RacyReader();
  const store = new MemoryStore();
  for (let i = 0; i < 3; i++) reader.orders.push(cancelled());
  const { clock, book, loop, sent } = await freshAgent(reader, store);
  await loop.tick();

  reader.nextOrderIdAheadOnce = 5_000n;
  for (let i = 0; i < 4; i++) {
    clock.now += POLL_MS;
    await loop.tick();
  }
  assert.equal(loop.status.scan?.top, "4", "the ids that do not exist were not consumed");

  const victim = await placeOrder(reader, store, [STOP]);
  assert.equal(victim.id, 4n);
  reader.push(370_00000000n, reader.now + 10n);
  reader.now += 20n;
  for (let i = 0; i < 20; i++) {
    clock.now += POLL_MS;
    await loop.tick();
  }
  assert.equal(sent.length, 1);
  assert.deepEqual(book.open(), []);
});
