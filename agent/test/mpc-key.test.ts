// MAINNET.md M2: the MPC CKD domain key is pinned in the measured compose. A lying NEAR RPC can
// neither make the agent verify a CKD response against a key of its own, nor start the agent while
// it answers another key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";

import { loadOrderKey, type OrderKeyAgent } from "../src/agent.ts";
import { appId, decodeNearKey, encodeNearKey, orderKeyPath } from "../src/ckd.ts";
import { config } from "../src/config.ts";
import { checkMpcCkdKey, KNOWN_MPC_CKD_KEYS, MpcKeyPinError, parseMpcCkdKey, resolvePinnedMpcCkdKey } from "../src/mpc-key.ts";
import { withRetry } from "../src/retry.ts";
import { agreedMpcCkdKey, teeComposeFile } from "../scripts/tee-compose.ts";

const DST = "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_";
const REAL_MSK = 4242424242424242424242n;
const FORGED_MSK = 777777777777777777n;
const mpcKey = (msk: bigint) => encodeNearKey(bls.G2.Point.BASE.multiply(msk).toBytes(true), "bls12381g2");
const PINNED = mpcKey(REAL_MSK);
const TESTNET_KEY = KNOWN_MPC_CKD_KEYS["v1.signer-prod.testnet"];

/** CKD response of an MPC network with master key `msk` for the ephemeral key in `args`. */
function ckdResponse(msk: bigint, args: { pk1: string }, path: string) {
  const pk1 = bls.G1.Point.fromBytes(decodeNearKey(args.pk1, "bls12381g1"));
  const H = bls.G1.hashToCurve(new Uint8Array([...bls.G2.Point.BASE.multiply(msk).toBytes(true), ...appId(config.agentContractId, path)]), { DST });
  const y = 31337n;
  return {
    big_y: encodeNearKey(bls.G1.Point.BASE.multiply(y).toBytes(true), "bls12381g1"),
    big_c: encodeNearKey(H.multiply(msk).add(pk1.multiply(y)).toBytes(true), "bls12381g1"),
  };
}

/** A Shade client whose request_order_key answer comes from an MPC network with master key `msk`. */
function fakeAgent(msk: bigint) {
  const calls: string[] = [];
  const agent: OrderKeyAgent = {
    call: (async ({ methodName, args }: { methodName: string; args: { pk1: string; version: number } }) => {
      calls.push(methodName);
      if (methodName === "request_order_key") return ckdResponse(msk, args, orderKeyPath(args.version));
      return true;
    }) as OrderKeyAgent["call"],
  };
  return { agent, calls };
}

test("the recorded testnet and mainnet CKD keys are valid G2 points", () => {
  for (const key of Object.values(KNOWN_MPC_CKD_KEYS)) assert.equal(parseMpcCkdKey(key), key);
  assert.notEqual(KNOWN_MPC_CKD_KEYS["v1.signer"], TESTNET_KEY);
});

test("a malformed pin is refused", () => {
  assert.throws(() => parseMpcCkdKey("ed25519:abc"), MpcKeyPinError);
  assert.throws(() => parseMpcCkdKey(TESTNET_KEY.slice(0, -4)), MpcKeyPinError);
  assert.throws(() => parseMpcCkdKey(encodeNearKey(new Uint8Array(96).fill(7), "bls12381g2")), MpcKeyPinError);
});

test("a TEE agent refuses to start without a pinned key, local mode falls back to the known key", () => {
  assert.throws(() => resolvePinnedMpcCkdKey({ pinned: undefined, mpcContractId: "v1.signer-prod.testnet", localMode: false }), /refuses to start/);
  assert.throws(() => resolvePinnedMpcCkdKey({ pinned: "  ", mpcContractId: "v1.signer-prod.testnet", localMode: false }), MpcKeyPinError);
  assert.equal(resolvePinnedMpcCkdKey({ pinned: undefined, mpcContractId: "v1.signer-prod.testnet", localMode: true }), TESTNET_KEY);
  assert.throws(() => resolvePinnedMpcCkdKey({ pinned: undefined, mpcContractId: "other.testnet", localMode: true }), MpcKeyPinError);
  assert.equal(resolvePinnedMpcCkdKey({ pinned: PINNED, mpcContractId: "v1.signer-prod.testnet", localMode: false }), PINNED);
});

test("the boot check passes when every answering RPC returns the pinned key", async () => {
  const sources = [
    { url: "a", read: async () => PINNED },
    { url: "b", read: async () => Promise.reject(new Error("429")) },
    { url: "c", read: async () => PINNED },
  ];
  assert.equal(await checkMpcCkdKey(PINNED, sources), 2);
});

test("the boot check refuses to start when one RPC answers another key", async () => {
  const sources = [
    { url: "honest", read: async () => PINNED },
    { url: "lying", read: async () => mpcKey(FORGED_MSK) },
  ];
  await assert.rejects(checkMpcCkdKey(PINNED, sources), (e: unknown) => e instanceof MpcKeyPinError && /lying answers/.test(e.message));
  await assert.rejects(checkMpcCkdKey(PINNED, [{ url: "null", read: async () => null }]), MpcKeyPinError);
});

test("an RPC outage is retried, a mismatch is not", async () => {
  await assert.rejects(checkMpcCkdKey(PINNED, [{ url: "down", read: async () => Promise.reject(new Error("fetch failed")) }]), (e: unknown) => !(e instanceof MpcKeyPinError));
  let attempts = 0;
  const logs: string[] = [];
  await assert.rejects(
    withRetry(
      "MPC key check",
      // A second attempt resolves, so a retried mismatch fails the test instead of looping.
      async () => (++attempts > 1 ? -1 : checkMpcCkdKey(PINNED, [{ url: "lying", read: async () => mpcKey(FORGED_MSK) }])),
      { initialMs: 1, fatal: (e) => e instanceof MpcKeyPinError, log: (m) => logs.push(m) },
    ),
    MpcKeyPinError,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(logs, []);
  let outages = 0;
  const agreed = await withRetry(
    "MPC key check",
    () => checkMpcCkdKey(PINNED, [{ url: "flaky", read: async () => (outages++ < 2 ? Promise.reject(new Error("fetch failed")) : PINNED) }]),
    { initialMs: 1, fatal: (e) => e instanceof MpcKeyPinError, log: () => {} },
  );
  assert.equal(agreed, 1);
  assert.equal(outages, 3);
});

test("loadOrderKey verifies against the pinned key and publishes the derived key", async () => {
  const { agent, calls } = fakeAgent(REAL_MSK);
  const key = await loadOrderKey(agent, 2, PINNED);
  assert.equal(key.version, 2);
  assert.match(key.publicKey, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(calls, ["request_order_key", "set_order_public_key"]);
});

test("a forged CKD response fails against the pinned key and nothing is published", async () => {
  // A lying RPC answers request_order_key with a response of its own master key (and would answer
  // the matching domain key if asked). The pinned key makes the pairing fail.
  const { agent, calls } = fakeAgent(FORGED_MSK);
  await assert.rejects(loadOrderKey(agent, 1, PINNED), /verification/);
  assert.deepEqual(calls, ["request_order_key"]);
  // The same response passes against the forger's key, which is what the pin rules out.
  const forged = fakeAgent(FORGED_MSK);
  await loadOrderKey(forged.agent, 1, mpcKey(FORGED_MSK));
  assert.deepEqual(forged.calls, ["request_order_key", "set_order_public_key"]);
});

test("the TEE compose pins the MPC CKD key and the image digest", () => {
  const input = {
    image: `docker.io/veils26/veilstop-agent@sha256:${"ab".repeat(32)}`,
    agentContractId: "veilstop-agent-tee-fe2d65.testnet",
    mpcContractId: "v1.signer-prod.testnet",
    mpcCkdPublicKey: TESTNET_KEY,
    nearRpc: "https://rpc.testnet.near.org",
    robinhoodRpc: "https://rpc.testnet.chain.robinhood.com",
    supabaseUrl: "https://example.supabase.co",
  };
  const compose = teeComposeFile(input);
  assert.ok(compose.includes(`      MPC_CKD_PUBLIC_KEY: ${TESTNET_KEY}\n`));
  assert.ok(compose.includes(`    image: ${input.image}\n`));
  assert.throws(() => teeComposeFile({ ...input, mpcCkdPublicKey: "bls12381g2:abc" }), MpcKeyPinError);
  assert.throws(() => teeComposeFile({ ...input, image: "docker.io/veils26/veilstop-agent:latest" }), /digest/);
});

test("the image step pins only a key every RPC agrees on and the code knows", () => {
  const ok = [
    { url: "a", key: TESTNET_KEY },
    { url: "b", key: TESTNET_KEY },
  ];
  assert.equal(agreedMpcCkdKey(TESTNET_KEY, ok, "v1.signer-prod.testnet"), TESTNET_KEY);
  assert.throws(() => agreedMpcCkdKey(TESTNET_KEY, [...ok, { url: "c", key: PINNED }], "v1.signer-prod.testnet"), /c answers/);
  assert.throws(() => agreedMpcCkdKey(undefined, ok, "x.testnet"), /no known CKD key/);
  assert.throws(() => agreedMpcCkdKey(TESTNET_KEY, [], "v1.signer-prod.testnet"), /no NEAR RPC/);
});
