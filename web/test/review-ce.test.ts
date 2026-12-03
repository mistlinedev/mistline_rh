// Code review fixes: the liveness relay streams the agent's body and stops past the cap even without
// content-length, and the /verify recipe filters the four registers and reads the approved set.
import { test } from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error plain JS module shared with the Pages Function
import { handle, MAX_BODY_BYTES, readCapped } from "../src/agent-status/relay.mjs";
import { approvedSetCommands, reproduceCommands, RTMR_JQ, type Reproduced } from "../src/lib/reproduce.ts";

const URL_OK = "https://55133b3f2647fb2eeee5dd64aa931483c566ca11-3140.dstack-pha1-prod5.phala.network/status";

/** A body of `chunks` chunks of `size` bytes with no content-length, counting how many were pulled. */
function endless(chunks: number, size: number) {
  const seen = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled >= chunks) return controller.close();
      seen.pulled++;
      controller.enqueue(new Uint8Array(size).fill(0x20));
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { response: new Response(stream, { headers: { "content-type": "application/json" } }), seen };
}

test("readCapped stops reading past the cap when no content-length is sent", async () => {
  const { response, seen } = endless(1_000, 4_096);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(await readCapped(response, MAX_BODY_BYTES), undefined);
  assert.equal(seen.cancelled, true);
  assert.ok(seen.pulled <= Math.ceil(MAX_BODY_BYTES / 4_096) + 2, `pulled ${seen.pulled} chunks`);
});

test("readCapped returns a streamed body under the cap", async () => {
  const body = JSON.stringify({ mode: "tee" });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(body);
      controller.enqueue(bytes.slice(0, 5));
      controller.enqueue(bytes.slice(5));
      controller.close();
    },
  });
  assert.equal(await readCapped(new Response(stream), MAX_BODY_BYTES), body);
});

test("the relay answers too large for a streamed body without content-length", async () => {
  const { response } = endless(1_000, 4_096);
  const res = await handle(new Request("https://mistline.tech/api/agent-status"), { statusUrl: URL_OK, fetch: async () => response });
  const out = JSON.parse(await res.text());
  assert.equal(out.reachable, false);
  assert.equal(out.reason, "too large");
});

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
  rtmrs: { mrtd: "0".repeat(96), rtmr0: "0".repeat(96), rtmr1: "0".repeat(96), rtmr2: "0".repeat(96) },
  at: "2026-12-02T14:30:00.000Z",
};

test("the recipe filters the four registers with jq and reads get_approved_measurements over NEAR RPC", () => {
  assert.equal(RTMR_JQ, "{mrtd,rtmr0,rtmr1,rtmr2}");
  const source = { contractId: "veilstop-agent-tee-fe2d65.testnet", rpcUrl: "https://rpc.testnet.near.org" };
  const text = reproduceCommands(sample, source).join("\n");
  assert.ok(text.includes("--json dstack-0.5.15/metadata.json | jq '{mrtd,rtmr0,rtmr1,rtmr2}'"));
  assert.ok(text.includes("curl -s https://rpc.testnet.near.org"));
  assert.ok(text.includes('"method_name":"get_approved_measurements"'));
  assert.ok(text.includes('"account_id":"veilstop-agent-tee-fe2d65.testnet"'));
  assert.ok(text.includes("jq '.[].rtmrs | {mrtd,rtmr0,rtmr1,rtmr2}'"));
  // The JSON body sits inside single quotes, so it must not contain one.
  const body = /-d '([^']*)'/.exec(text)?.[1];
  assert.ok(body);
  assert.equal(JSON.parse(body).params.args_base64, "e30=");
  assert.deepEqual(approvedSetCommands(source).length, 4);
  // Without a contract the recipe has no NEAR step.
  assert.ok(!reproduceCommands(sample).join("\n").includes("get_approved_measurements"));
  // Public copy: no em dash and no semicolons.
  assert.ok(!/[\u2014;]/.test(text));
});
