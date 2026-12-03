import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";

import {
  deriveOrderKeyPair,
  envelopeKeyVersion,
  exportPublicKey,
  importPublicKey,
  openOrder,
  sealOrder,
  suite,
  type OrderEnvelope,
} from "../src/encryption.ts";
import { computeCommitment, type CommitmentContext, type OrderParams } from "../src/order.ts";

const ctx: CommitmentContext = {
  chainId: 46630,
  escrow: "0x00000000000000000000000000000000000e5c40",
  owner: "0x1111111111111111111111111111111111111111",
  token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
  amount: 10n ** 18n,
  expiry: 1_800_000_000n,
};
const params: OrderParams = { kind: 0, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };
const salt: Hex = "0x0101010101010101010101010101010101010101010101010101010101010101";
const ikm = new Uint8Array(32).fill(7);

async function agentKeys() {
  const pair = await deriveOrderKeyPair(ikm);
  return { pair, publicHex: await exportPublicKey(pair.publicKey) };
}

function flipByte(hex: Hex, index: number): Hex {
  const body = hex.slice(2);
  const byte = (parseInt(body.slice(index * 2, index * 2 + 2), 16) ^ 1).toString(16).padStart(2, "0");
  return `0x${body.slice(0, index * 2)}${byte}${body.slice(index * 2 + 2)}` as Hex;
}

test("seal in the browser, open in the agent", async () => {
  const { pair, publicHex } = await agentKeys();
  const browserKey = await importPublicKey(publicHex);
  const { commitment, envelope } = await sealOrder(browserKey, ctx, params, salt);
  assert.equal(commitment, computeCommitment(ctx, params, salt));
  const opened = await openOrder(pair.privateKey, ctx, commitment, envelope);
  assert.deepEqual(opened, { params, salt });
});

test("the envelope does not contain the trigger in plain text", async () => {
  const { publicHex } = await agentKeys();
  const { envelope } = await sealOrder(await importPublicKey(publicHex), ctx, params, salt);
  const raw = JSON.stringify(envelope);
  assert.ok(!raw.includes("38000000000"));
  assert.ok(!raw.includes(salt.slice(2)));
});

test("derived order key is deterministic and 32 bytes", async () => {
  const a = await agentKeys();
  const b = await agentKeys();
  assert.equal(a.publicHex, b.publicHex);
  assert.equal(a.publicHex.length, 66);
  const other = await exportPublicKey((await deriveOrderKeyPair(new Uint8Array(32).fill(8))).publicKey);
  assert.notEqual(other, a.publicHex);
  await assert.rejects(deriveOrderKeyPair(new Uint8Array(16)), /ikm/);
});

test("a ciphertext moved to another order fails", async () => {
  const { pair, publicHex } = await agentKeys();
  const { commitment, envelope } = await sealOrder(await importPublicKey(publicHex), ctx, params, salt);
  const bob = { ...ctx, owner: "0x2222222222222222222222222222222222222222" as const };
  await assert.rejects(openOrder(pair.privateKey, bob, commitment, envelope));
  await assert.rejects(openOrder(pair.privateKey, { ...ctx, chainId: 4663 }, commitment, envelope));
  await assert.rejects(
    openOrder(pair.privateKey, ctx, computeCommitment(ctx, { ...params, triggerPrice: 1n }, salt), envelope),
  );
});

test("a tampered ciphertext or encapsulated key fails", async () => {
  const { pair, publicHex } = await agentKeys();
  const { commitment, envelope } = await sealOrder(await importPublicKey(publicHex), ctx, params, salt);
  await assert.rejects(openOrder(pair.privateKey, ctx, commitment, { ...envelope, ct: flipByte(envelope.ct, 3) }));
  await assert.rejects(openOrder(pair.privateKey, ctx, commitment, { ...envelope, enc: flipByte(envelope.enc, 0) }));
});

test("the wrong agent key fails", async () => {
  const { publicHex } = await agentKeys();
  const { commitment, envelope } = await sealOrder(await importPublicKey(publicHex), ctx, params, salt);
  const stranger = await suite.kem.generateKeyPair();
  await assert.rejects(openOrder(stranger.privateKey, ctx, commitment, envelope));
});

test("params that do not hash to the commitment are rejected even if they decrypt", async () => {
  // An attacker encrypts other params to the agent key under someone else's commitment.
  const { pair, publicHex } = await agentKeys();
  const realCommitment = computeCommitment(ctx, params, salt);
  const fake = await sealOrder(await importPublicKey(publicHex), ctx, { ...params, triggerPrice: 1n }, salt);
  // Re-seal the fake payload under the real commitment's associated data.
  const forged: OrderEnvelope = await (async () => {
    const { associatedData } = await import("../src/encryption.ts");
    const pt = new TextEncoder().encode(
      JSON.stringify({ v: 1, kind: 0, triggerPrice: "1", slippageBps: 100, salt }),
    );
    const sealed = await suite.seal(
      { recipientPublicKey: await importPublicKey(publicHex), info: new TextEncoder().encode("veilstop-order-v1") },
      pt,
      associatedData(ctx, realCommitment),
    );
    const toHex = (b: ArrayBuffer) => `0x${Buffer.from(b).toString("hex")}` as Hex;
    return { ...fake.envelope, enc: toHex(sealed.enc), ct: toHex(sealed.ct) };
  })();
  await assert.rejects(openOrder(pair.privateKey, ctx, realCommitment, forged), /does not match commitment/);
});

test("audit F-08: the envelope names its order key version, 1 by default", async () => {
  const { pair, publicHex } = await agentKeys();
  const browserKey = await importPublicKey(publicHex);
  const v1 = await sealOrder(browserKey, ctx, params, salt);
  assert.equal(v1.envelope.kv, 1);
  const v3 = await sealOrder(browserKey, ctx, params, salt, 3);
  assert.equal(v3.envelope.kv, 3);
  assert.equal(envelopeKeyVersion(v3.envelope), 3);
  // kv is a label, not part of the ciphertext: the same key still opens it.
  assert.deepEqual(await openOrder(pair.privateKey, ctx, v3.commitment, v3.envelope), { params, salt });
  // Envelopes sealed before key versions have no kv and read as version 1.
  const { kv: _drop, ...legacy } = v1.envelope;
  assert.equal(envelopeKeyVersion(legacy), 1);
  for (const bad of [0, -1, 1.5, 65]) {
    assert.throws(() => envelopeKeyVersion({ kv: bad }), /bad order key version/);
    await assert.rejects(sealOrder(browserKey, ctx, params, salt, bad), /bad order key version/);
  }
});
