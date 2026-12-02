import { test } from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error plain JS module shared with the Pages Function
import { bucketOf, handle, MODEL } from "../src/near-ai/proxy.mjs";

const ORIGIN = "https://mistline.pages.dev";
const KEY64 = "ab".repeat(32);
const e2ee = { "x-encryption-version": "3", "x-signing-algo": "ed25519", "x-client-pub-key": KEY64, "x-model-pub-key": KEY64, "x-encrypt-all-fields": "true" };

function upstream() {
  const calls: { url: string; headers: Headers; body?: Uint8Array }[] = [];
  const fetch = async (url: string, init: { headers: Headers; body?: Uint8Array }) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return new Response('{"id":"chatcmpl-1",  "x":1}', { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const chat = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/near-ai/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...e2ee, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("forwards an encrypted chat byte for byte, adds the key and returns the upstream bytes unchanged", async () => {
  const u = upstream();
  const raw = `{"model":"${MODEL}",  "max_tokens":600,"messages":[{"role":"user","content":"ciphertext"}]}`;
  const r = await handle(chat(raw), { apiKey: "k", ip: "1.1.1.1", fetch: u.fetch, now: 1 });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '{"id":"chatcmpl-1",  "x":1}');
  assert.equal(u.calls[0].url, "https://cloud-api.near.ai/v1/chat/completions");
  assert.equal(u.calls[0].headers.get("authorization"), "Bearer k");
  assert.equal(u.calls[0].headers.get("x-model-pub-key"), KEY64);
  assert.equal(new TextDecoder().decode(u.calls[0].body), raw);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
});

test("refuses plaintext chat, other models, streams, missing caps and cross-site calls", async () => {
  const u = upstream();
  const ok = { model: MODEL, max_tokens: 600, messages: [] };
  const cases: Array<[Request, number]> = [
    [chat(ok, { "x-encryption-version": "", "x-client-pub-key": "" }), 400],
    [chat(ok, { "x-encryption-version": "2" }), 400],
    [chat(ok, { "x-encrypt-all-fields": "" }), 400],
    [chat({ ...ok, model: "moonshotai/kimi-k3" }), 400],
    [chat({ ...ok, stream: true }), 400],
    [chat({ ...ok, max_tokens: undefined }), 400],
    [chat({ ...ok, max_tokens: 100_000 }), 400],
    [chat(ok, { origin: "https://evil.example" }), 403],
    [chat(ok, { "sec-fetch-site": "cross-site" }), 403],
    [chat("x".repeat(70_000)), 413],
    [new Request(`${ORIGIN}/api/near-ai/v1/models`), 404],
    [new Request(`${ORIGIN}/api/near-ai/v1/attestation/report?model=moonshotai/kimi-k3`), 400],
    [new Request(`${ORIGIN}/api/near-ai/v1/attestation/report?nonce=1&evil=1`), 400],
  ];
  for (const [req, status] of cases) assert.equal((await handle(req, { apiKey: "k", ip: "2.2.2.2", fetch: u.fetch, now: 1 })).status, status);
  assert.equal(u.calls.length, 0, "nothing refused reaches upstream");
  assert.equal((await handle(chat(ok), { apiKey: "", fetch: u.fetch })).status, 503);
});

test("serves the gateway and model reports, model metadata and signatures", async () => {
  const u = upstream();
  const get = (p: string) => handle(new Request(`${ORIGIN}/api/near-ai/v1/${p}`), { apiKey: "k", ip: "3.3.3.3", fetch: u.fetch, now: 1 });
  assert.equal((await get("attestation/report?nonce=ab&signing_algo=ed25519")).status, 200);
  assert.equal((await get(`attestation/report?model=${encodeURIComponent(MODEL)}&provider=near&nonce=ab`)).status, 200);
  assert.equal((await get(`model/${encodeURIComponent(MODEL)}`)).status, 200);
  assert.equal((await get("signature/chatcmpl-af9573e3-351c?signing_algo=ed25519")).status, 200);
  assert.equal(u.calls.length, 4);
});

test("rate limits chats per address", async () => {
  const u = upstream();
  const ok = { model: MODEL, max_tokens: 600, messages: [] };
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await handle(chat(ok), { apiKey: "k", ip: "9.9.9.9", fetch: u.fetch, now: 1000 })).status;
  assert.equal(last, 429);
  assert.equal((await handle(chat(ok), { apiKey: "k", ip: "9.9.9.9", fetch: u.fetch, now: 1000 + 11 * 60_000 })).status, 200);
});

test("refuses request options the copilot never sends and repeated query keys", async () => {
  const u = upstream();
  const ok = { model: MODEL, max_tokens: 600, messages: [] };
  const cases: Request[] = [
    chat({ ...ok, stream: "true" }),
    chat({ ...ok, max_completion_tokens: 100_000 }),
    chat({ ...ok, thinking_token_budget: 100_000 }),
    chat({ ...ok, functions: [{ name: "x" }] }),
    chat({ ...ok, tool_choice: "auto" }),
    chat({ ...ok, stream_options: { include_usage: true } }),
    new Request(`${ORIGIN}/api/near-ai/v1/attestation/report?model=${encodeURIComponent(MODEL)}&model=deepseek-ai/DeepSeek-V3.1`),
    new Request(`${ORIGIN}/api/near-ai/v1/signature/abcdef123?signing_algo=ed25519&signing_algo=ecdsa`),
  ];
  for (const req of cases) assert.equal((await handle(req, { apiKey: "k", ip: "3.3.3.3", fetch: u.fetch, now: 1 })).status, 400, req.url);
  assert.equal(u.calls.length, 0);
  const sdk = await handle(chat({ ...ok, stream: false, thinking_token_budget: 512, max_completion_tokens: 1500 }), { apiKey: "k", ip: "3.3.3.4", fetch: u.fetch, now: 1 });
  assert.equal(sdk.status, 200, "the copilot's own options still pass");
});

test("IPv6 addresses share one bucket per /64, however the prefix is written", () => {
  assert.equal(bucketOf("2001:db8:0:0::1"), "2001:db8:0:0");
  assert.equal(bucketOf("2001:db8:0:0:ffff:1:2:3"), "2001:db8:0:0");
  assert.equal(bucketOf("2001:db8::abcd"), "2001:db8:0:0");
  assert.equal(bucketOf("2001:0db8:0001:0002:aaaa::"), "2001:db8:1:2");
  assert.equal(bucketOf("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(bucketOf("203.0.113.7"), "203.0.113.7");
  assert.equal(bucketOf(""), "");
});

test("200 chats from one /64 whose prefix holds zero groups are limited like one address", async () => {
  const u = upstream();
  const ok = { model: MODEL, max_tokens: 600, messages: [] };
  let limitedCount = 0;
  for (let i = 1; i <= 200; i++) {
    const r = await handle(chat(ok), { apiKey: "k", ip: `2001:db8:0:0::${i.toString(16)}`, fetch: u.fetch, now: 5_000_000 });
    if (r.status === 429) limitedCount++;
  }
  assert.equal(limitedCount, 170);
});
