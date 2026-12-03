import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveOrderKeyPair,
  ENVELOPE_VERSION as SHARED_VERSION,
  exportPublicKey,
  importPublicKey,
  KIND_STOP_LOSS,
  MAX_ORDER_KEY_VERSION,
  randomSalt,
  sealOrder,
  SUITE_ID as SHARED_SUITE,
  type OrderParams,
} from "@veilstop/shared";

// @ts-expect-error plain JS module shared with the Pages Function
import { handle, parseUpload, readCapped, ENVELOPE_VERSION, SUITE_ID, MAX_KEY_VERSION, MAX_BODY_BYTES } from "../src/envelopes/upload.mjs";
// @ts-expect-error plain JS module shared with the Pages Functions
import { networkKey, ownerKey, hostAllowed, dbConfig } from "../src/edge/db.mjs";

const ORIGIN = "https://mistline.tech";
const ESCROW = "0x6fec7a7e0c5f8d3827fa21bf556792a7c7e4e2a8";
const DEPLOYMENT = { chainId: 46630, escrow: ESCROW };
const DB = { url: "https://db.example", anonKey: "anon", token: "t".repeat(40), hmacKey: "h".repeat(40) };
const OWNER = "0x1111111111111111111111111111111111111111";
const COMMITMENT = `0x${"ab".repeat(32)}`;
const ENVELOPE = { v: 1, suite: SUITE_ID, enc: `0x${"01".repeat(32)}`, ct: `0x${"02".repeat(200)}`, kv: 2 };
const good = () => ({ chainId: 46630, escrow: ESCROW, owner: OWNER, commitment: COMMITMENT, envelope: { ...ENVELOPE } });

function store(answer: unknown = "ok", status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

const post = (body: unknown, headers: Record<string, string> = {}, path = "/api/envelopes") =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

let ipSeq = 0;
const freshIp = () => `198.51.100.${++ipSeq}`;

test("the upload Function mirrors the shared envelope format", () => {
  assert.equal(ENVELOPE_VERSION, SHARED_VERSION);
  assert.equal(SUITE_ID, SHARED_SUITE);
  assert.equal(MAX_KEY_VERSION, MAX_ORDER_KEY_VERSION);
});

test("a real sealed envelope passes the shape check", async () => {
  const pair = await deriveOrderKeyPair(new Uint8Array(32).fill(7));
  const recipient = await importPublicKey(await exportPublicKey(pair.publicKey));
  const ctx = { chainId: 46630, escrow: ESCROW as `0x${string}`, owner: OWNER as `0x${string}`, token: OWNER as `0x${string}`, amount: 10n ** 17n, expiry: 2_000_000_000n };
  const params: OrderParams = { kind: KIND_STOP_LOSS, triggerPrice: 99_999_999_999_999_999_999_999_999n, slippageBps: 100, trailBps: 0 };
  const { commitment, envelope } = await sealOrder(recipient, ctx, params, randomSalt(), 64);
  const row = parseUpload({ chainId: 46630, escrow: ESCROW, owner: OWNER, commitment, envelope }, DEPLOYMENT);
  assert.equal(typeof row, "object", String(row));
  assert.ok(JSON.stringify({ chainId: 46630, escrow: ESCROW, owner: OWNER, commitment, envelope }).length < MAX_BODY_BYTES / 2);
});

test("stores a good upload through upload_envelope with a keyed network bucket, never the IP", async () => {
  const s = store();
  const ip = "203.0.113.9";
  const r = await handle(post({ ...good(), owner: OWNER.toUpperCase().replace("0X", "0x"), commitment: COMMITMENT.toUpperCase().replace("0X", "0x") }), { db: DB, deployment: DEPLOYMENT, ip, fetch: s.fetch, now: 1 });
  assert.equal(r.status, 201);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, "https://db.example/rest/v1/rpc/upload_envelope");
  const headers = s.calls[0].init.headers as Record<string, string>;
  assert.equal(headers.apikey, "anon");
  assert.equal(headers.authorization, "Bearer anon");
  const args = JSON.parse(String(s.calls[0].init.body));
  assert.equal(args.p_token, DB.token);
  assert.equal(args.p_chain_id, 46630);
  assert.equal(args.p_escrow, ESCROW);
  assert.equal(args.p_owner, OWNER);
  assert.equal(args.p_commitment, COMMITMENT);
  assert.deepEqual(args.p_envelope, ENVELOPE);
  assert.match(args.p_ip_bucket, /^[0-9a-f]{64}$/);
  assert.equal(args.p_ip_bucket, await networkKey(DB.hmacKey, "upload", ip));
  assert.equal(args.p_owner_bucket, await ownerKey(DB.hmacKey, 46630, OWNER, ip));
  assert.notEqual(args.p_owner_bucket, args.p_ip_bucket);
  assert.ok(!String(s.calls[0].init.body).includes(ip), "the IP never reaches the database");
  assert.ok(!String(s.calls[0].init.body).includes(DB.hmacKey), "the HMAC key never reaches the database");
  assert.ok(!JSON.stringify(headers).includes(DB.hmacKey));
});

test("the owner bucket is keyed by chain, owner and network, so another network cannot spend it", async () => {
  const k = "k".repeat(40);
  const a = await ownerKey(k, 46630, OWNER, "203.0.113.9");
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, await ownerKey(k, 46630, OWNER.toUpperCase().replace("0X", "0x"), "203.0.113.9"));
  assert.notEqual(a, await ownerKey(k, 46630, OWNER, "203.0.113.10"), "another network gets its own bucket");
  assert.notEqual(a, await ownerKey(k, 4663, OWNER, "203.0.113.9"), "another chain gets its own bucket");
  assert.notEqual(a, await ownerKey(k, 46630, "0x2222222222222222222222222222222222222222", "203.0.113.9"));
  assert.notEqual(a, await ownerKey("j".repeat(40), 46630, OWNER, "203.0.113.9"), "needs the secret");
  assert.equal(await ownerKey(k, 46630, OWNER, "2001:db8:1:2::1"), await ownerKey(k, 46630, OWNER, "2001:db8:1:2::9"), "per /64");
});

test("fails closed with 503 when the HMAC key or the edge token is missing", async () => {
  const s = store();
  for (const db of [{ ...DB, hmacKey: "" }, { ...DB, token: "" }, undefined]) {
    const r = await handle(post(good()), { db, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
    assert.equal(r.status, 503);
  }
  assert.equal(s.calls.length, 0);
});

test("a chunked body is read as a stream and cancelled once it passes the cap", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(1024).fill(32));
    },
    cancel() {
      cancelled = true;
    },
  });
  const s = store();
  const req = new Request(`${ORIGIN}/api/envelopes`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: endless,
    duplex: "half",
  } as RequestInit);
  assert.equal(req.headers.get("content-length"), null);
  const r = await handle(req, { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
  assert.equal(r.status, 413);
  assert.ok(cancelled, "the rest of the stream is cancelled");
  assert.ok(pulled <= MAX_BODY_BYTES / 1024 + 3, `pulled ${pulled} chunks`);
  assert.equal(s.calls.length, 0);
  const small = new Request(`${ORIGIN}/api/envelopes`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: new ReadableStream({
      start(c) {
        const bytes = new TextEncoder().encode(JSON.stringify(good()));
        c.enqueue(bytes.slice(0, 10));
        c.enqueue(bytes.slice(10));
        c.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  assert.equal((await handle(small, { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 })).status, 201);
  assert.equal((await readCapped(new Request(ORIGIN, { method: "POST", body: "abc" }), 3)).byteLength, 3);
  assert.equal(await readCapped(new Request(ORIGIN, { method: "POST", body: "abcd" }), 3), undefined);
});

test("refuses bad shapes, other chains and escrows, oversize bodies and cross-site posts before the database", async () => {
  const s = store();
  const env = (e: Record<string, unknown>) => ({ ...good(), envelope: { ...ENVELOPE, ...e } });
  const cases: Array<[Request, number]> = [
    [post({ ...good(), chainId: 4663 }), 400],
    [post({ ...good(), chainId: "46630" }), 400],
    [post({ ...good(), escrow: "0x0000000000000000000000000000000000000001" }), 400],
    [post({ ...good(), owner: "0x123" }), 400],
    [post({ ...good(), owner: `0x${"0".repeat(40)}` }), 400],
    [post({ ...good(), commitment: `0x${"0".repeat(64)}` }), 400],
    [post({ ...good(), commitment: "0xabc" }), 400],
    [post({ ...good(), extra: 1 }), 400],
    [post(env({ v: 2 })), 400],
    [post(env({ suite: "other" })), 400],
    [post(env({ enc: "0x01" })), 400],
    [post(env({ enc: `0x${"AB".repeat(32)}` })), 400],
    [post(env({ ct: "0x0" })), 400],
    [post(env({ ct: "0x01" })), 400],
    [post(env({ ct: `0x${"02".repeat(1025)}` })), 413],
    [post(env({ kv: 0 })), 400],
    [post(env({ kv: 65 })), 400],
    [post(env({ kv: 1.5 })), 400],
    [post(env({ note: "x" })), 400],
    [post({ ...good(), envelope: [] }), 400],
    [post([good()]), 400],
    [post("not json"), 400],
    [post(good(), { origin: "https://evil.example" }), 403],
    [post(good(), { origin: "", "sec-fetch-site": "cross-site" }), 403],
    [post(good(), { "content-type": "text/plain" }), 415],
    [post(good(), {}, "/api/envelopes/x"), 404],
    [new Request(`${ORIGIN}/api/envelopes`), 405],
  ];
  for (const [i, [req, status]] of cases.entries()) {
    const r = await handle(req, { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
    const want = status === 413 ? [400, 413] : [status];
    assert.ok(want.includes(r.status), `case ${i} answered ${r.status}`);
  }
  assert.equal(s.calls.length, 0, "nothing refused reaches the database");
  assert.equal((await handle(post(good()), { db: undefined, deployment: DEPLOYMENT, fetch: s.fetch })).status, 503);
});

test("a ciphertext over the cap and a body over 4 KB are refused", async () => {
  const s = store();
  const big = await handle(post({ ...good(), envelope: { ...ENVELOPE, ct: `0x${"02".repeat(1025)}` } }), { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
  assert.ok([400, 413].includes(big.status));
  const huge = await handle(post(JSON.stringify(good()) + " ".repeat(MAX_BODY_BYTES)), { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
  assert.equal(huge.status, 413);
  assert.equal(s.calls.length, 0);
});

test("maps the database answers: rate limit, refusal, constraint error and outage", async () => {
  const cases: Array<[unknown, number, number]> = [
    ["rate_limited", 200, 429],
    ["bad_request", 200, 400],
    ["forbidden", 200, 502],
    [{ code: "23514", message: "check constraint" }, 400, 400],
    [{ message: "down" }, 503, 502],
  ];
  for (const [answer, status, want] of cases) {
    const s = store(answer, status);
    const r = await handle(post(good()), { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: s.fetch, now: 1 });
    assert.equal(r.status, want, JSON.stringify(answer));
    const text = await r.text();
    assert.ok(!text.includes("check constraint") && !text.includes("down"), "database details stay private");
  }
  const thrown = await handle(post(good()), { db: DB, deployment: DEPLOYMENT, ip: freshIp(), fetch: async () => { throw new Error("network"); }, now: 1 });
  assert.equal(thrown.status, 502);
});

test("the isolate limit refuses a flood from one network before the database", async () => {
  const s = store();
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await handle(post(good()), { db: DB, deployment: DEPLOYMENT, ip: "192.0.2.77", fetch: s.fetch, now: 10_000 })).status);
  assert.equal(statuses.filter((x) => x === 201).length, 30);
  assert.equal(statuses[30], 429);
  assert.equal(s.calls.length, 30);
  const later = await handle(post(good()), { db: DB, deployment: DEPLOYMENT, ip: "192.0.2.77", fetch: s.fetch, now: 10_000 + 11 * 60_000 });
  assert.equal(later.status, 201);
});

test("SITE_HOSTS keeps the Function off other hosts", async () => {
  const s = store();
  const onPagesDev = new Request("https://mistline.pages.dev/api/envelopes", { method: "POST", headers: { "content-type": "application/json", origin: "https://mistline.pages.dev" }, body: JSON.stringify(good()) });
  assert.equal((await handle(onPagesDev, { db: DB, deployment: DEPLOYMENT, ip: freshIp(), siteHosts: "mistline.tech, www.mistline.tech", fetch: s.fetch, now: 1 })).status, 404);
  assert.equal((await handle(post(good()), { db: DB, deployment: DEPLOYMENT, ip: freshIp(), siteHosts: "mistline.tech", fetch: s.fetch, now: 1 })).status, 201);
  assert.equal(hostAllowed(new Request("https://a.example/x"), ""), true);
  assert.equal(hostAllowed(new Request("https://A.example/x"), "a.example"), true);
});

test("network keys are per label and per /64, and need the secret", async () => {
  const a = await networkKey("s".repeat(40), "upload", "2001:db8:1:2::1");
  assert.equal(a, await networkKey("s".repeat(40), "upload", "2001:db8:1:2:ffff::9"));
  assert.notEqual(a, await networkKey("s".repeat(40), "copilot", "2001:db8:1:2::1"));
  assert.notEqual(a, await networkKey("x".repeat(40), "upload", "2001:db8:1:2::1"));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("dbConfig needs the URL, the anon key, the edge token and a separate HMAC key", () => {
  assert.equal(dbConfig({ SUPABASE_URL: "https://x.supabase.co/", SUPABASE_ANON_KEY: "a" }), undefined);
  assert.equal(dbConfig({ SUPABASE_URL: "https://x.supabase.co/", SUPABASE_ANON_KEY: "a", SUPABASE_EDGE_TOKEN: "t" }), undefined, "no HMAC key, fail closed");
  assert.deepEqual(dbConfig({ SUPABASE_URL: "https://x.supabase.co/", SUPABASE_ANON_KEY: "a", SUPABASE_EDGE_TOKEN: "t", EDGE_HMAC_KEY: "h" }), { url: "https://x.supabase.co", anonKey: "a", token: "t", hmacKey: "h" });
});
