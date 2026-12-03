// Audit F-08: order key versions. The agent keeps every version up to the contract's current one,
// opens each envelope with the version it names, and picks up a rotation without a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { exportPublicKey } from "@veilstop/shared";

import { OrderKeyRing, type OrderKey } from "../src/agent.ts";
import { orderKeyPath, ORDER_KEY_PATH } from "../src/ckd.ts";
import { OrderBook } from "../src/orderbook.ts";
import { agentKey, agentKeyV2, CHAIN_ID, ESCROW, FakeReader, MemoryStore, placeOrder } from "./fixtures.ts";

const STOP = { kind: 0 as const, triggerPrice: 370_00000000n, slippageBps: 100, trailBps: 0 };

async function fakeKey(version: number): Promise<OrderKey> {
  const { pair } = version === 1 ? await agentKey() : await agentKeyV2();
  return { version, keyPair: pair, publicKey: (await exportPublicKey(pair.publicKey)) as `0x${string}`, fingerprint: `fp${version}` };
}

test("order key paths: v1 is the path used before versions", () => {
  assert.equal(ORDER_KEY_PATH, "veilstop/order-key/v1");
  assert.equal(orderKeyPath(2), "veilstop/order-key/v2");
  assert.throws(() => orderKeyPath(0));
});

test("key ring loads every version up to the current one, once each", async () => {
  let current = 1;
  const loads: number[] = [];
  const ring = new OrderKeyRing(
    async (v) => {
      loads.push(v);
      return fakeKey(v);
    },
    async () => current,
  );
  assert.deepEqual(await ring.refresh(), [1]);
  assert.deepEqual(await ring.refresh(), []);
  current = 2;
  // Two overlapping refreshes load version 2 once.
  const [a, b] = await Promise.all([ring.refresh(), ring.refresh()]);
  assert.deepEqual(a, [2]);
  assert.deepEqual(b, [2]);
  assert.deepEqual(loads, [1, 2]);
  assert.deepEqual(ring.versions, [1, 2]);
  assert.equal(ring.current?.version, 2);
  assert.ok(ring.privateKey(1));
  assert.ok(ring.privateKey(2));
  assert.equal(ring.privateKey(3), undefined);
});

test("key ring keeps loaded versions when a later load fails and retries it next time", async () => {
  let fail = true;
  const ring = new OrderKeyRing(
    async (v) => {
      if (v === 2 && fail) throw new Error("MPC busy");
      return fakeKey(v);
    },
    async () => 2,
  );
  await assert.rejects(ring.refresh(), /MPC busy/);
  assert.deepEqual(ring.versions, [1]);
  fail = false;
  assert.deepEqual(await ring.refresh(), [2]);
});

test("key ring refuses a loader that returns the wrong version", async () => {
  const ring = new OrderKeyRing(async () => fakeKey(1), async () => 2);
  await assert.rejects(ring.refresh(), /loaded order key version 1 for 2/);
});

test("order book opens v1 envelopes without kv and v2 envelopes with kv 2", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const k1 = await agentKey();
  const k2 = await agentKeyV2();
  const keys = new Map([
    [1, k1.pair.privateKey],
    [2, k2.pair.privateKey],
  ]);
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: (v) => keys.get(v) });
  await placeOrder(reader, store, [STOP]);
  // An envelope from before key versions has no kv field at all.
  delete (store.rows[0].envelope as { kv?: number }).kv;
  await placeOrder(reader, store, [STOP], { sealTo: k2.publicKey, keyVersion: 2 });
  await book.sync();
  assert.deepEqual(
    book.open().map((o) => o.legs.length),
    [1, 1],
  );
});

test("an envelope for a version the agent has not loaded yet opens after the rotation is picked up", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const k2 = await agentKeyV2();
  const keys = new Map<number, CryptoKey>([[1, (await agentKey()).pair.privateKey]]);
  let clock = 0;
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: (v) => keys.get(v), keyRetryMs: 1000, now: () => clock });
  await placeOrder(reader, store, [STOP], { sealTo: k2.publicKey, keyVersion: 2 });
  await book.sync();
  assert.equal(book.open()[0].legs.length, 0);
  keys.set(2, k2.pair.privateKey);
  clock += 60_000;
  await book.sync();
  assert.equal(book.open()[0].legs.length, 1);
});

test("a mislabelled or out of range kv never opens and never throws out of sync", async () => {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const k1 = await agentKey();
  const k2 = await agentKeyV2();
  const keys = new Map([
    [1, k1.pair.privateKey],
    [2, k2.pair.privateKey],
  ]);
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: (v) => keys.get(v) });
  // Sealed to v1 but labelled v2: the v2 key cannot open it.
  await placeOrder(reader, store, [STOP]);
  (store.rows[0].envelope as { kv?: number }).kv = 2;
  await placeOrder(reader, store, [STOP]);
  (store.rows[1].envelope as { kv?: number }).kv = 999;
  await book.sync();
  assert.deepEqual(
    book.open().map((o) => o.legs.length),
    [0, 0],
  );
});
