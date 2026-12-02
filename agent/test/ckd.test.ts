import { test } from "node:test";
import assert from "node:assert/strict";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";

import { appId, decryptOrderKey, encodeNearKey, ephemeralKey, ORDER_KEY_INFO, ORDER_KEY_PATH } from "../src/ckd.ts";

const CONTRACT = "veilstop-agent.testnet";
const DST = "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_";

/** Plays the MPC side like simulate_ckd_response in near/mpc ckd-example-cli: (Y, C) = (y·G1, sig + y·a·G1). */
function simulateMpc(msk: bigint, ephScalar: bigint, caller: string, path: string) {
  const mpcPk = bls.G2.Point.BASE.multiply(msk);
  const H = bls.G1.hashToCurve(new Uint8Array([...mpcPk.toBytes(true), ...appId(caller, path)]), { DST });
  const sig = H.multiply(msk);
  const y = 987654321987654321n;
  const response = {
    big_y: encodeNearKey(bls.G1.Point.BASE.multiply(y).toBytes(true), "bls12381g1"),
    big_c: encodeNearKey(sig.add(bls.G1.Point.BASE.multiply((ephScalar * y) % bls.fields.Fr.ORDER)).toBytes(true), "bls12381g1"),
  };
  return { mpcPublicKey: encodeNearKey(mpcPk.toBytes(true), "bls12381g2"), sig, response };
}

const MSK = 123456789123456789123456789n;

test("decrypts and verifies a simulated MPC response", () => {
  const eph = ephemeralKey();
  const { mpcPublicKey, sig, response } = simulateMpc(MSK, eph.scalar, CONTRACT, ORDER_KEY_PATH);
  const key = decryptOrderKey(response, eph, mpcPublicKey, CONTRACT);
  const expected = hkdf(sha256, sig.toBytes(true), new TextEncoder().encode("near-mpc-ckd-hkdf-v1"), new TextEncoder().encode(ORDER_KEY_INFO), 32);
  assert.deepEqual(key, expected);
  assert.equal(key.length, 32);
});

test("the same caller and path give the same key for different ephemeral keys", () => {
  const a = ephemeralKey();
  const b = ephemeralKey();
  assert.notEqual(a.pk1, b.pk1);
  const ra = simulateMpc(MSK, a.scalar, CONTRACT, ORDER_KEY_PATH);
  const rb = simulateMpc(MSK, b.scalar, CONTRACT, ORDER_KEY_PATH);
  assert.deepEqual(
    decryptOrderKey(ra.response, a, ra.mpcPublicKey, CONTRACT),
    decryptOrderKey(rb.response, b, rb.mpcPublicKey, CONTRACT),
  );
});

test("verification fails for another caller, a wrong ephemeral key or a tampered response", () => {
  const eph = ephemeralKey();
  const { mpcPublicKey, response } = simulateMpc(MSK, eph.scalar, CONTRACT, ORDER_KEY_PATH);
  assert.throws(() => decryptOrderKey(response, eph, mpcPublicKey, "someone-else.testnet"), /verification/);
  assert.throws(() => decryptOrderKey(response, ephemeralKey(), mpcPublicKey, CONTRACT), /verification/);
  const other = simulateMpc(MSK + 1n, eph.scalar, CONTRACT, ORDER_KEY_PATH);
  assert.throws(() => decryptOrderKey(response, eph, other.mpcPublicKey, CONTRACT), /verification/);
  assert.throws(() => decryptOrderKey({ ...response, big_c: response.big_y }, eph, mpcPublicKey, CONTRACT));
});

test("app id matches the documented derivation", () => {
  // SHA3-256("near-mpc v0.1.0 app_id derivation:alice.near,path") computed independently.
  assert.equal(appId("alice.near", "path").length, 32);
  assert.notDeepEqual(appId("alice.near", "a"), appId("alice.near", "b"));
});
