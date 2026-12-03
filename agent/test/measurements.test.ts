// MAINNET.md M2: the approved RTMRs are recomputed with dstack-mr from the public dstack OS image.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  checkAgainstReproduced,
  checkSha256Sums,
  diffRtmrs,
  DSTACK_MR,
  HOST_FLAGS,
  INSTANCE_SHAPES,
  OS_IMAGES,
  parseRtmrs,
  recipeFor,
  RUST_IMAGE,
  VERIFIER_IMAGE,
  type Reproduced,
  type Rtmrs,
} from "../scripts/measurements-recipe.ts";

const deployment = JSON.parse(readFileSync(new URL("../../deployments/robinhood-testnet.json", import.meta.url), "utf8"));
const APPROVED: Rtmrs = deployment.agentTee.measurements.rtmrs;

function reproduced(rtmrs: Rtmrs = APPROVED): Reproduced {
  return {
    dstackVersion: "0.5.15",
    instanceType: "tdx.small",
    cpu: 1,
    memory: "2G",
    osImageUrl: OS_IMAGES["0.5.15"].url,
    osImageSha256: OS_IMAGES["0.5.15"].tarSha256,
    osImageHash: OS_IMAGES["0.5.15"].osImageHash,
    dstackMr: { ...DSTACK_MR },
    rustImage: RUST_IMAGE,
    verifierImage: VERIFIER_IMAGE,
    flags: [...HOST_FLAGS],
    rtmrs,
    at: "2026-12-02T14:30:00.000Z",
  };
}

test("the recipe for the live CVM: dstack 0.5.15 on tdx.small, 1 vCPU and 2G", () => {
  const r = recipeFor(deployment.agentTee.dstackVersion, deployment.agentTee.instanceType);
  assert.deepEqual(r.measureArgs, ["measure", "-c", "1", "-m", "2G", "--two-pass-add-pages", "true", "--pic", "true", "--json", "dstack-0.5.15/metadata.json"]);
  // The os_image_hash Phala reported at provision is the one the recipe checks.
  assert.equal(r.image.osImageHash, deployment.agentTee.phala.osImageHash);
  assert.equal(DSTACK_MR.tag, `v${deployment.agentTee.dstackVersion}`);
  assert.match(RUST_IMAGE, /@sha256:[0-9a-f]{64}$/);
  assert.match(VERIFIER_IMAGE, /@sha256:[0-9a-f]{64}$/);
});

test("the recipe refuses a dstack version, instance type or dstack-mr tag it does not know", () => {
  assert.throws(() => recipeFor("0.5.16", "tdx.small"), /no dstack 0.5.16 OS image/);
  assert.throws(() => recipeFor("0.5.15", "tdx.tiny"), /unknown instance type/);
  // An OS image added without moving dstack-mr to the same tag is refused.
  assert.throws(() => recipeFor("0.5.16", "tdx.small", { ...OS_IMAGES, "0.5.16": OS_IMAGES["0.5.15"] }), /dstack-mr is pinned to v0.5.15/);
  assert.equal(recipeFor("0.5.16", "tdx.small", { "0.5.16": OS_IMAGES["0.5.15"] }, { tag: "v0.5.16" }).shape.cpu, 1);
  assert.equal(INSTANCE_SHAPES["tdx.medium"].memory, "4G");
});

test("dstack-mr output is parsed strictly", () => {
  assert.deepEqual(parseRtmrs(JSON.stringify(APPROVED)), APPROVED);
  assert.throws(() => parseRtmrs({ ...APPROVED, rtmr2: APPROVED.rtmr2.slice(2) }), /rtmr2/);
  assert.throws(() => parseRtmrs({ ...APPROVED, mrtd: APPROVED.mrtd.toUpperCase() }), /mrtd/);
  assert.throws(() => parseRtmrs({ mrtd: APPROVED.mrtd }), /rtmr0/);
});

test("diffRtmrs names every register that differs", () => {
  assert.deepEqual(diffRtmrs(APPROVED, APPROVED), []);
  assert.deepEqual(diffRtmrs(APPROVED, { ...APPROVED, rtmr0: "0".repeat(96), mrtd: "1".repeat(96) }), ["mrtd", "rtmr0"]);
});

test("sha256sum.txt must cover the files with their real hashes", () => {
  const sums = `${"a".repeat(64)}  ovmf.fd\n${"b".repeat(64)}  bzImage\n`;
  const real: Record<string, string> = { "ovmf.fd": "a".repeat(64), bzImage: "b".repeat(64) };
  assert.deepEqual(checkSha256Sums(sums, (f) => real[f]), ["ovmf.fd", "bzImage"]);
  assert.throws(() => checkSha256Sums(sums, (f) => (f === "bzImage" ? "c".repeat(64) : real[f])), /bzImage hashes to/);
  assert.throws(() => checkSha256Sums("", () => ""), /empty/);
  assert.throws(() => checkSha256Sums("not a line", () => ""), /bad sha256sum.txt line/);
});

test("the approve step refuses RTMRs that differ from the recorded reproduction", () => {
  assert.equal(checkAgainstReproduced(APPROVED, reproduced(), "0.5.15", "tdx.small"), true);
  assert.throws(() => checkAgainstReproduced({ ...APPROVED, rtmr0: "0".repeat(96) }, reproduced(), "0.5.15", "tdx.small"), /rtmr0 that dstack-mr does not reproduce/);
  // Nothing recorded, or recorded for another OS version or size: nothing to compare with.
  assert.equal(checkAgainstReproduced({ ...APPROVED, rtmr0: "0".repeat(96) }, undefined, "0.5.15", "tdx.small"), false);
  assert.equal(checkAgainstReproduced(APPROVED, reproduced(), "0.5.15", "tdx.medium"), false);
});

test("a recorded reproduction in the deployment file equals the approved set", () => {
  const r = deployment.agentTee.reproduced as Reproduced | undefined;
  if (!r) return;
  assert.deepEqual(diffRtmrs(parseRtmrs(r.rtmrs), APPROVED), []);
  assert.deepEqual(r.dstackMr, DSTACK_MR);
  assert.equal(r.osImageHash, OS_IMAGES[r.dstackVersion].osImageHash);
});
