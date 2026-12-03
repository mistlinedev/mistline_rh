import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";

import { OrderBook } from "../src/orderbook.ts";
import { agentKey, v1Key, CHAIN_ID, ESCROW, FakeReader, MemoryStore, OWNER, placeOrder } from "./fixtures.ts";

async function setup() {
  const reader = new FakeReader();
  const store = new MemoryStore();
  let clock = 0;
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey), keyRetryMs: 1000, now: () => clock });
  return { reader, store, book, tick: (ms: number) => (clock += ms) };
}

test("discovers orders and decrypts both bracket legs", async () => {
  const { reader, store, book } = await setup();
  const { commitments, salts } = await placeOrder(reader, store, [
    { kind: 0, triggerPrice: 370_00000000n, slippageBps: 100, trailBps: 0 },
    { kind: 1, triggerPrice: 420_00000000n, slippageBps: 150, trailBps: 0 },
  ]);
  await book.sync();
  const [o] = book.open();
  assert.equal(o.legs.length, 2);
  assert.deepEqual(o.legs.map((l) => l.commitment).sort(), commitments.map((c) => c.toLowerCase()).sort());
  assert.ok(o.legs.some((l) => l.salt === salts[0] && l.params.triggerPrice === 370_00000000n));
});

test("drops a leg above the slippage limit stored with the order and keeps one at the limit", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(
    reader,
    store,
    [
      { kind: 0, triggerPrice: 370_00000000n, slippageBps: 100, trailBps: 0 },
      { kind: 1, triggerPrice: 420_00000000n, slippageBps: 101, trailBps: 0 },
    ],
    { maxSlippageBps: 100 },
  );
  await book.sync();
  const [o] = book.open();
  assert.equal(o.maxSlippageBps, 100);
  assert.deepEqual(
    o.legs.map((l) => l.params.slippageBps),
    [100],
  );
});

test("keeps buy legs on a buy order and drops legs of the wrong side", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [{ kind: 3, triggerPrice: 370_00000000n, slippageBps: 100, trailBps: 0 }], { buy: true, amount: 50_000_000n });
  await placeOrder(reader, store, [{ kind: 0, triggerPrice: 370_00000000n, slippageBps: 100, trailBps: 0 }], { buy: true });
  await placeOrder(reader, store, [{ kind: 4, triggerPrice: 420_00000000n, slippageBps: 100, trailBps: 0 }]);
  await book.sync();
  const [buy, wrongOnBuy, wrongOnSell] = book.open();
  assert.equal(buy.buy, true);
  assert.equal(buy.legs.length, 1);
  assert.equal(buy.legs[0].params.kind, 3);
  assert.equal(wrongOnBuy.legs.length, 0);
  assert.equal(wrongOnSell.legs.length, 0);
});

test("ignores junk and ciphertexts copied from another order", async () => {
  const { reader, store, book } = await setup();
  const a = await placeOrder(reader, store, [{ kind: 0, triggerPrice: 1n, slippageBps: 1, trailBps: 0 }]);
  const victimRow = store.rows[0];
  // Junk under the commitment of order 2, plus order 1's real ciphertext replayed under it.
  const b = await placeOrder(reader, store, [{ kind: 0, triggerPrice: 2n, slippageBps: 1, trailBps: 0 }], { amount: 5n });
  store.rows.unshift(
    { chainId: CHAIN_ID, escrow: ESCROW, owner: OWNER, commitment: b.commitments[0], envelope: { ...victimRow.envelope, ct: "0x00" as Hex } },
    { chainId: CHAIN_ID, escrow: ESCROW, owner: OWNER, commitment: b.commitments[0], envelope: victimRow.envelope },
  );
  await book.sync();
  const byId = new Map(book.open().map((o) => [o.id, o]));
  assert.equal(byId.get(a.id)?.legs[0].params.triggerPrice, 1n);
  assert.equal(byId.get(b.id)?.legs.length, 1);
  assert.equal(byId.get(b.id)?.legs[0].params.triggerPrice, 2n);
});

test("retries a missing ciphertext only after the retry delay", async () => {
  const { reader, store, book, tick } = await setup();
  await placeOrder(reader, store, [{ kind: 0, triggerPrice: 1n, slippageBps: 1, trailBps: 0 }]);
  const saved = store.rows.splice(0);
  await book.sync();
  assert.equal(book.open()[0].legs.length, 0);
  store.rows.push(...saved);
  await book.sync();
  assert.equal(book.open()[0].legs.length, 0, "inside the retry delay");
  tick(1000);
  await book.sync();
  assert.equal(book.open()[0].legs.length, 1);
  const reads = store.reads;
  tick(5000);
  await book.sync();
  assert.equal(store.reads, reads, "no reads once every leg is known");
});

test("drops orders that close onchain", async () => {
  const { reader, store, book } = await setup();
  await placeOrder(reader, store, [{ kind: 0, triggerPrice: 1n, slippageBps: 1, trailBps: 0 }]);
  await placeOrder(reader, store, [{ kind: 0, triggerPrice: 1n, slippageBps: 1, trailBps: 0 }]);
  await book.sync();
  assert.equal(book.open().length, 2);
  reader.orders[0].status = 3;
  await book.sync();
  assert.deepEqual(book.open().map((o) => o.id), [2n]);
  assert.equal(book.closed, 1);
});
