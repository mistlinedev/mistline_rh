// MAINNET.md M2: the dstack-mr recipe on /verify comes from the synced deployment data, and the
// measured compose's pinned MPC CKD key is read from the served app compose.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { pinnedMpcKey, reproduceCommands, rtmrsDiffer, type Reproduced } from "../src/lib/reproduce.ts";

const data = JSON.parse(readFileSync(new URL("../src/generated/deployment.json", import.meta.url), "utf8"));
const APPROVED = data.tee.measurements.rtmrs;
const TESTNET_KEY = "bls12381g2:xeYho48G2Sr9oJz4gw9sLGZGspeeKpHZvMDAwWvoNTRnVMFJH96GxX98TT2MRhTtsot1wcGR1Ti2Xh8PCsbYJ2enbLNdJXDvTYSK8aTE3nJ5NZXU7Kt1F6mFtReWs5pR4kj";
// v1.signer, the mainnet key recorded in agent/src/mpc-key.ts.
const MAINNET_KEY = "bls12381g2:24mhN4RnB2CbiUkAfukyh4s1CT6dUNd9Pc8kRnL4LvAP3tcxhUupbphmfbmwHSi66aFCiZkMgiH2KqXWJLD7JUeAFhoLS3WQbzWcpUzhERLqxyocwT9Xrd4WNvEuKavxmXdR";

const sample: Reproduced = {
  dstackVersion: "0.5.15",
  instanceType: "tdx.small",
  cpu: 1,
  memory: "2G",
  osImageUrl: "https://github.com/Dstack-TEE/meta-dstack/releases/download/v0.5.15/dstack-0.5.15.tar.gz",
  osImageSha256: "6f74f48f6d7aaf6fd17b952cd556f6709a70a5eb5c36086e3478b9bafa723a52",
  osImageHash: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
  dstackMr: { repo: "https://github.com/Dstack-TEE/dstack.git", tag: "v0.5.15", commit: "95f2351ad6cb9419569c7f59ffac02b7e6d2cbc5" },
  rustImage: "rust:1.92.0-bookworm@sha256:e90e846de4124376164ddfbaab4b0774c7bdeef5e738866295e5a90a34a307a2",
  verifierImage: "dstacktee/dstack-verifier:0.5.11@sha256:06a20b777e59196c7f54b0cd02ffe567df6d05ae39a0b2fea9cb0642fb23c1fd",
  flags: ["--two-pass-add-pages", "true", "--pic", "true"],
  rtmrs: APPROVED,
  at: "2026-12-02T14:30:00.000Z",
};

test("the recipe commands carry every pinned value of the reproduction", () => {
  const text = reproduceCommands(sample).join("\n");
  for (const value of [sample.osImageUrl, sample.osImageSha256, sample.osImageHash, sample.dstackMr.tag, sample.dstackMr.commit, sample.rustImage, sample.verifierImage]) {
    assert.ok(text.includes(value), value);
  }
  assert.ok(text.includes("measure -c 1 -m 2G --two-pass-add-pages true --pic true --json dstack-0.5.15/metadata.json"));
  assert.ok(text.includes('echo "6f74f48f6d7aaf6fd17b952cd556f6709a70a5eb5c36086e3478b9bafa723a52  dstack-0.5.15.tar.gz" | sha256sum -c'));
  // Public copy: no em dash and no semicolons.
  assert.ok(!/[\u2014;]/.test(text));
});

test("rtmrsDiffer names the registers that differ", () => {
  assert.deepEqual(rtmrsDiffer(APPROVED, APPROVED), []);
  assert.deepEqual(rtmrsDiffer(APPROVED, { ...APPROVED, rtmr1: "0".repeat(96) }), ["rtmr1"]);
});

test("the pinned MPC CKD key is read from the docker compose", () => {
  assert.equal(pinnedMpcKey(`    environment:\n      MPC_CONTRACT_ID: v1.signer-prod.testnet\n      MPC_CKD_PUBLIC_KEY: ${TESTNET_KEY}\n`), TESTNET_KEY);
  assert.equal(pinnedMpcKey("    environment:\n      MPC_CONTRACT_ID: v1.signer-prod.testnet\n"), undefined);
  assert.equal(pinnedMpcKey("      MPC_CKD_PUBLIC_KEY: ed25519:abc\n"), undefined);
  // The served compose pins the key of the network the site was synced for (older testnet images had no pin).
  const served = JSON.parse(readFileSync(new URL("../public/data/app-compose.json", import.meta.url), "utf8")).docker_compose_file as string;
  const pinned = pinnedMpcKey(served);
  if (data.chainId === 4663) assert.equal(pinned, MAINNET_KEY);
  else assert.ok(pinned === undefined || pinned === TESTNET_KEY);
});

test("a synced reproduction equals the approved set it was recorded for", () => {
  const r = data.tee.reproduced as Reproduced | undefined;
  if (!r) return;
  assert.deepEqual(rtmrsDiffer(r.rtmrs, APPROVED), []);
  assert.equal(r.dstackVersion, data.tee.dstackVersion);
  assert.equal(r.instanceType, data.tee.instanceType);
});
