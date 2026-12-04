import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// @ts-expect-error plain JS deploy script
import { DEFAULT_MARKER, REFUSAL, uploadReady } from "../scripts/check-upload-ready.mjs";

const missing = () => {
  throw new Error("ENOENT");
};

test("refuses without a marker or the env flag, and points at the rollout steps", () => {
  const r = uploadReady({ env: {}, read: missing });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no marker/);
  assert.match(REFUSAL, /docs\/OFFCHAIN\.md/);
  assert.match(REFUSAL, /steps 1 to 4/);
  assert.match(REFUSAL, /EDGE_HMAC_KEY/);
  assert.match(DEFAULT_MARKER.replace(/\\/g, "/"), /\.local\/rollout\.json$/);
});

test("accepts ENVELOPE_UPLOAD_LIVE=1 or a marker with envelopeUploadLive true, nothing else", () => {
  assert.deepEqual(uploadReady({ env: { ENVELOPE_UPLOAD_LIVE: "1" }, read: missing }), { ok: true, via: "ENVELOPE_UPLOAD_LIVE" });
  assert.equal(uploadReady({ env: { ENVELOPE_UPLOAD_LIVE: "true" }, read: missing }).ok, false);
  const read = (text: string) => () => text;
  assert.equal(uploadReady({ env: {}, marker: "m.json", read: read('{"envelopeUploadLive": true}') }).ok, true);
  assert.equal(uploadReady({ env: {}, marker: "m.json", read: read('{"envelopeUploadLive": "yes"}') }).ok, false);
  assert.equal(uploadReady({ env: {}, marker: "m.json", read: read("{}") }).ok, false);
  assert.match(uploadReady({ env: {}, marker: "m.json", read: read("not json") }).reason, /not JSON/);
  assert.equal(uploadReady({ env: { ROLLOUT_FILE: "x.json" }, read: (p: string) => (p === "x.json" ? '{"envelopeUploadLive": true}' : missing()) }).ok, true);
});

test("npm run deploy runs the check after the build and leak check, before the upload", () => {
  // npm run deploy runs scripts/deploy-mainnet.mjs (audit F10-08), so the order is read from its main().
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.deploy, "node scripts/deploy-mainnet.mjs");
  const source = readFileSync(new URL("../scripts/deploy-mainnet.mjs", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("function main()"));
  const at = (needle: string) => {
    const i = body.indexOf(needle);
    assert.ok(i >= 0, `${needle} missing from deploy-mainnet.mjs main()`);
    return i;
  };
  assert.ok(at("assertMainnetBuild(") < at('run("npm run build")'));
  assert.ok(at("check-upload-ready.mjs") > at("leak-check.mjs") && at("leak-check.mjs") > at('run("npm run build")'));
  assert.ok(at("check-upload-ready.mjs") < at("wrangler pages deploy"));
});

test("the script exits 1 with the refusal when nothing confirms the rollout", () => {
  const script = fileURLToPath(new URL("../scripts/check-upload-ready.mjs", import.meta.url));
  const env = { ...process.env, ENVELOPE_UPLOAD_LIVE: "", ROLLOUT_FILE: fileURLToPath(new URL("./fixtures/no-such-rollout.json", import.meta.url)) };
  const r = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to deploy/);
  const ok = spawnSync(process.execPath, [script], { env: { ...env, ENVELOPE_UPLOAD_LIVE: "1" }, encoding: "utf8" });
  assert.equal(ok.status, 0);
});
