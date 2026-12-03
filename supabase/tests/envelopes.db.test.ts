// Database tests for audit F-12, run by supabase/tests/run.mjs against a local Postgres and PostgREST.
// They cover the token-gated upload, the limits, the lock, the agent's unchanged read path, the
// copilot counter and the prune functions, through the same HTTP calls the Functions and the VPS
// script make.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Hex } from "viem";

import { SupabaseOrderStore } from "../../packages/shared/src/store.ts";
import { pruneEnvelopes, supabasePruneDb, type OrderSource } from "../../ops/src/envelope-prune.ts";
// @ts-expect-error plain JS module shared with the Pages Function
import { handle } from "../../web/src/envelopes/upload.mjs";
// @ts-expect-error plain JS module shared with the Pages Function
import { dbLimiter } from "../../web/src/near-ai/proxy.mjs";

const URL_ = process.env.DBTEST_URL!;
const PG = process.env.DBTEST_PG!;
const ANON = process.env.DBTEST_ANON!;
const AUTHED = process.env.DBTEST_AUTHENTICATED!;
const SERVICE = process.env.DBTEST_SERVICE!;
const LOCK = process.env.DBTEST_LOCK!;
if (!URL_) throw new Error("run through supabase/tests/run.mjs");

const EDGE = randomBytes(24).toString("hex");
const HMAC = randomBytes(24).toString("hex");
const PRUNE = randomBytes(24).toString("hex");
const CHAIN = 46630;
const ESCROW = "0x6fec7a7e0c5f8d3827fa21bf556792a7c7e4e2a8";
const ENVELOPE = { v: 1, suite: "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305", enc: `0x${"01".repeat(32)}`, ct: `0x${"02".repeat(120)}`, kv: 1 };

const psql = (sql: string) => execFileSync("docker", ["exec", "-i", PG, "psql", "-v", "ON_ERROR_STOP=1", "-qtA", "-U", "postgres", "-d", "postgres"], { input: sql, encoding: "utf8" }).trim();
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const hex = (n: number, len = 64) => `0x${n.toString(16).padStart(len, "0")}`;
const owner = (n: number) => hex(n, 40);
const bucket = (n: number) => n.toString(16).padStart(64, "0");

/** The Functions call <supabase>/rest/v1/..., a bare PostgREST serves the same at /. */
const viaRest: typeof fetch = (input, init) => fetch(String(input).replace(`${URL_}/rest/v1/`, `${URL_}/`), init);

async function rpc(name: string, args: Record<string, unknown>, jwt = ANON) {
  const res = await fetch(`${URL_}/rpc/${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

const upload = (n: number, o: Partial<Record<string, unknown>> = {}) =>
  rpc("upload_envelope", {
    p_token: EDGE,
    p_ip_bucket: bucket(n),
    p_owner_bucket: bucket(n + 1_000_000),
    p_chain_id: CHAIN,
    p_escrow: ESCROW,
    p_owner: owner(n),
    p_commitment: hex(n),
    p_envelope: ENVELOPE,
    ...o,
  });

async function directInsert(n: number) {
  return fetch(`${URL_}/order_envelopes`, {
    method: "POST",
    headers: { authorization: `Bearer ${ANON}`, "content-type": "application/json", prefer: "return=minimal" },
    body: JSON.stringify({ chain_id: CHAIN, escrow: ESCROW, owner: owner(n), commitment: hex(n), envelope: ENVELOPE }),
  });
}

const count = (where = "true") => Number(psql(`select count(*) from public.order_envelopes where ${where}`));

test("setup: tokens stored as digests, test windows widened so an hour boundary cannot split a test", () => {
  psql(`insert into veilstop_private.edge_tokens (purpose, token_sha256) values ('edge', decode('${sha(EDGE)}', 'hex')), ('prune', decode('${sha(PRUNE)}', 'hex'))`);
  assert.equal(psql("select scope || ':' || max_hits || ':' || window_seconds from veilstop_private.rate_limits order by scope"), "copilot_chat:30:600\nupload_ip:30:3600\nupload_owner:20:3600");
  psql("update veilstop_private.rate_limits set window_seconds = 86400");
});

test("step 1 is additive: the anon key still inserts directly until the lock", async () => {
  assert.equal((await directInsert(1)).status, 201);
});

test("upload_envelope needs the edge token, never the prune token, and checks its inputs", async () => {
  assert.equal((await upload(10, { p_token: "wrong".repeat(10) })).body, "forbidden");
  assert.equal((await upload(10, { p_token: PRUNE })).body, "forbidden");
  assert.equal((await upload(10, { p_token: EDGE.slice(0, 20) })).body, "forbidden");
  assert.equal((await upload(10, { p_token: null })).body, "forbidden");
  assert.equal((await upload(10, { p_ip_bucket: "1.2.3.4" })).body, "bad_request");
  assert.equal((await upload(10, { p_owner: "0xABC" })).body, "bad_request");
  assert.equal((await upload(10, { p_owner_bucket: owner(10) })).body, "bad_request", "the owner bucket is a keyed hash, never the address");
  assert.equal((await upload(10, { p_owner_bucket: null })).body, "bad_request");
  assert.equal(count(`commitment = '${hex(10)}'`), 0);
  assert.deepEqual(await upload(10), { status: 200, body: "ok" });
  assert.equal(count(`commitment = '${hex(10)}'`), 1);
  const bad = await upload(11, { p_envelope: { ...ENVELOPE, ct: "0xZZ" } });
  assert.equal(bad.status, 400, "the table's check constraints still apply");
  assert.equal(Number(psql(`select coalesce(sum(hits), 0) from veilstop_private.rate_hits where bucket = '${bucket(11)}'`)), 0, "a refused row counts nothing");
});

test("only the anon role may call the entry points, and nobody reaches the private schema", async () => {
  const asUser = await rpc("upload_envelope", { p_token: EDGE, p_ip_bucket: bucket(12), p_owner_bucket: bucket(12), p_chain_id: CHAIN, p_escrow: ESCROW, p_owner: owner(12), p_commitment: hex(12), p_envelope: ENVELOPE }, AUTHED);
  assert.ok([401, 403].includes(asUser.status), `authenticated answered ${asUser.status}`);
  const asService = await rpc("upload_envelope", { p_token: EDGE, p_ip_bucket: bucket(12), p_owner_bucket: bucket(12), p_chain_id: CHAIN, p_escrow: ESCROW, p_owner: owner(12), p_commitment: hex(12), p_envelope: ENVELOPE }, SERVICE);
  assert.ok([401, 403].includes(asService.status), `service_role answered ${asService.status}`);
  for (const fn of ["hit", "is_full", "token_ok"]) assert.ok([401, 403, 404].includes((await rpc(fn, {})).status), fn);
  const tokens = await fetch(`${URL_}/edge_tokens`, { headers: { authorization: `Bearer ${ANON}` } });
  assert.ok([401, 403, 404].includes(tokens.status));
  const privileges = psql(`select string_agg(grantee || ':' || routine_name, ',' order by grantee, routine_name) from information_schema.role_routine_grants where routine_schema = 'veilstop_private' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')`);
  assert.equal(privileges, "");
  const read = await fetch(`${URL_}/order_envelopes?select=id`, { headers: { authorization: `Bearer ${ANON}` } });
  assert.ok([401, 403].includes(read.status), "anon still cannot read");
});

test("per network limit: 30 uploads, then refused, other networks unaffected", async () => {
  const net = 900;
  const results: string[] = [];
  for (let i = 0; i < 31; i++) results.push((await upload(1000 + i, { p_ip_bucket: bucket(net) })).body);
  assert.equal(results.filter((r) => r === "ok").length, 30);
  assert.equal(results[30], "rate_limited");
  assert.equal(count(`commitment = '${hex(1030)}'`), 0);
  for (let i = 0; i < 5; i++) assert.equal((await upload(1040 + i, { p_ip_bucket: bucket(net) })).body, "rate_limited");
  const hits = (b: string) => psql(`select coalesce(sum(hits), 0) from veilstop_private.rate_hits where scope = 'upload_ip' and bucket = '${b}'`);
  assert.equal(hits(bucket(net)), "30", "refused hits on a full window are not counted");
  assert.equal((await upload(1031, { p_ip_bucket: bucket(901) })).body, "ok");
});

test("per owner limit: keyed by the owner bucket, so another network cannot spend it, and a refusal spends nothing", async () => {
  const ownerBucket = bucket(7700);
  const results: string[] = [];
  for (let i = 0; i < 21; i++) results.push((await upload(2000 + i, { p_ip_bucket: bucket(5000 + i), p_owner: owner(77), p_owner_bucket: ownerBucket })).body);
  assert.equal(results.filter((r) => r === "ok").length, 20);
  assert.equal(results[20], "rate_limited");
  assert.equal(psql(`select hits from veilstop_private.rate_hits where scope = 'upload_owner' and bucket = '${ownerBucket}'`), "20");
  assert.equal(psql(`select coalesce(sum(hits), 0) from veilstop_private.rate_hits where scope = 'upload_ip' and bucket = '${bucket(5020)}'`), "0", "the network hit of a refused upload is not counted");
  // The same address from another network has its own bucket (the Function keys it by chain, owner and network).
  assert.equal((await upload(2050, { p_ip_bucket: bucket(5050), p_owner: owner(77), p_owner_bucket: bucket(7701) })).body, "ok");
  assert.equal(psql(`select count(*) from veilstop_private.rate_hits where bucket = '${owner(77)}' or bucket = '${owner(77).slice(2)}'`), "0", "the claimed address alone is never a bucket");
});

test("the Function stores through PostgREST, and the agent's service role read finds the row unchanged", async () => {
  const db = { url: URL_, anonKey: ANON, token: EDGE, hmacKey: HMAC };
  const commitment = hex(3000);
  const req = new Request("https://mistline.tech/api/envelopes", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://mistline.tech" },
    body: JSON.stringify({ chainId: CHAIN, escrow: ESCROW, owner: owner(3000), commitment, envelope: ENVELOPE }),
  });
  const res = await handle(req, { db, deployment: { chainId: CHAIN, escrow: ESCROW }, ip: "203.0.113.50", fetch: viaRest });
  assert.equal(res.status, 201, await res.clone().text());
  const agent = new SupabaseOrderStore({ url: URL_, key: SERVICE, fetch: viaRest });
  const rows = await agent.byCommitmentsBatch(CHAIN, ESCROW as `0x${string}`, [commitment as Hex]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].envelope, ENVELOPE);
  assert.equal(rows[0].owner.toLowerCase(), owner(3000));
});

test("step 2 locks the direct insert, uploads and the agent's read keep working", async () => {
  assert.equal(psql("select has_any_column_privilege('anon', 'public.order_envelopes', 'INSERT')"), "t");
  psql(readFileSync(LOCK, "utf8"));
  // Two layers, each checked on its own: the insert grant is gone and so is the insert policy.
  for (const role of ["anon", "authenticated"]) {
    assert.equal(psql(`select has_any_column_privilege('${role}', 'public.order_envelopes', 'INSERT')`), "f", `${role} insert grant`);
  }
  assert.equal(psql("select count(*) from pg_policies where schemaname = 'public' and tablename = 'order_envelopes' and cmd = 'INSERT'"), "0");
  assert.equal(psql("select has_table_privilege('service_role', 'public.order_envelopes', 'SELECT')"), "t", "the agent keeps its read");
  const direct = await directInsert(4000);
  assert.ok([401, 403].includes(direct.status), `direct insert answered ${direct.status}`);
  assert.equal(count(`commitment = '${hex(4000)}'`), 0);
  const legacy = new SupabaseOrderStore({ url: URL_, key: ANON, fetch: viaRest });
  await assert.rejects(legacy.put({ chainId: CHAIN, escrow: ESCROW as `0x${string}`, owner: owner(4001) as `0x${string}`, commitment: hex(4001) as Hex, envelope: ENVELOPE as never }), /HTTP 40[13]/);
  assert.equal((await upload(4002, { p_ip_bucket: bucket(4002), p_owner_bucket: bucket(4002) })).body, "ok");
  const agent = new SupabaseOrderStore({ url: URL_, key: SERVICE, fetch: viaRest });
  assert.equal((await agent.byCommitments(CHAIN, ESCROW as `0x${string}`, [hex(4002) as Hex])).length, 1);
  psql(readFileSync(LOCK, "utf8"));
});

test("edge_rate_hit counts copilot chats per network and accepts only copilot scopes", async () => {
  const hit = (b: string, scope = "copilot_chat", token = EDGE) => rpc("edge_rate_hit", { p_token: token, p_scope: scope, p_bucket: b });
  assert.equal((await hit(bucket(1), "copilot_chat", PRUNE)).body, "forbidden");
  assert.equal((await hit(bucket(1), "upload_ip")).body, "bad_request");
  assert.equal((await hit(bucket(1), "copilot_unknown")).body, "bad_request");
  assert.equal((await hit("1.2.3.4")).body, "bad_request");
  const results: string[] = [];
  for (let i = 0; i < 31; i++) results.push((await hit(bucket(6000))).body);
  assert.equal(results.filter((r) => r === "ok").length, 30);
  assert.equal(results[30], "rate_limited");
  const limiter = dbLimiter({ url: URL_, anonKey: ANON, token: EDGE, hmacKey: HMAC }, "198.51.100.200", { fetch: viaRest });
  assert.equal(await limiter(), "ok");
});

test("prune functions: prune token only, the grace period is enforced in the database, other chains are untouched", async () => {
  psql("delete from public.order_envelopes");
  psql(`insert into public.order_envelopes (chain_id, escrow, owner, commitment, envelope, created_at) values
    (${CHAIN}, '${ESCROW}', '${owner(1)}', '${hex(1)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${ESCROW}', '${owner(1)}', '${hex(2)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${ESCROW}', '${owner(1)}', '${hex(3)}', '${JSON.stringify(ENVELOPE)}', now() - interval '30 minutes'),
    (${CHAIN}, '${owner(999)}', '${owner(1)}', '${hex(4)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${owner(998)}', '${owner(1)}', '${hex(5)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (4663, '${owner(999)}', '${owner(1)}', '${hex(6)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days')`);
  const args = { p_chain_id: CHAIN, p_escrow: ESCROW, p_min_age_seconds: 0, p_after_id: 0, p_limit: 100 };
  assert.ok([401, 403].includes((await rpc("envelope_prune_candidates", { ...args, p_token: EDGE })).status), "the edge token cannot prune");
  const cand = await rpc("envelope_prune_candidates", { ...args, p_token: PRUNE });
  assert.equal(cand.status, 200);
  assert.deepEqual(cand.body.map((r: { commitment: string }) => r.commitment), [hex(1), hex(2)], "a 30 minute old row is no candidate even with min age 0");
  assert.ok(!JSON.stringify(cand.body).includes("enc"), "candidates carry no ciphertext");
  const youngId = Number(psql(`select id from public.order_envelopes where commitment = '${hex(3)}'`));
  const ids = [...cand.body.map((r: { id: number }) => r.id), youngId];
  const pruned = await rpc("envelope_prune", { p_token: PRUNE, p_chain_id: CHAIN, p_escrow: ESCROW, p_ids: ids, p_min_age_seconds: 0 });
  assert.deepEqual(pruned, { status: 200, body: 2 });
  assert.equal(count(`commitment = '${hex(3)}'`), 1, "the young row survives");
  const tooMany = await rpc("envelope_prune", { p_token: PRUNE, p_chain_id: CHAIN, p_escrow: ESCROW, p_ids: Array.from({ length: 1001 }, (_, i) => i), p_min_age_seconds: 0 });
  assert.equal(tooMany.status, 400);
  assert.ok([401, 403].includes((await rpc("envelope_prune_escrows", { p_token: EDGE, p_chain_id: CHAIN, p_min_age_seconds: 0 })).status), "the edge token cannot list escrows");
  const escrows = await rpc("envelope_prune_escrows", { p_token: PRUNE, p_chain_id: CHAIN, p_min_age_seconds: 0 });
  assert.equal(escrows.status, 200);
  assert.deepEqual(
    escrows.body,
    [
      { escrow: owner(998), row_count: 1 },
      { escrow: owner(999), row_count: 1 },
    ],
    "only escrows with rows older than an hour on this chain, the young row and the 4663 row are not listed",
  );
  assert.equal(count(`chain_id = 4663`), 1, "another chain is never touched");
});

test("pruneEnvelopes end to end: deletes the old junk row, keeps the rows orders use", async () => {
  psql("delete from public.order_envelopes");
  const rows = [
    [hex(11), "2 days"],
    [hex(12), "2 days"],
    [hex(13), "2 days"],
    [hex(14), "10 minutes"],
  ];
  psql(`insert into public.order_envelopes (chain_id, escrow, owner, commitment, envelope, created_at) values ${rows
    .map(([c, age]) => `(${CHAIN}, '${ESCROW}', '${owner(1)}', '${c}', '${JSON.stringify(ENVELOPE)}', now() - interval '${age}')`)
    .join(",")}`);
  psql("insert into veilstop_private.rate_hits values ('upload_ip', 'old', now() - interval '3 days', 1)");
  const orders: OrderSource = {
    chainId: async () => CHAIN,
    nextOrderId: async () => 3n,
    commitments: async () => [
      [hex(11) as Hex, `0x${"0".repeat(64)}` as Hex],
      [hex(99) as Hex, hex(13) as Hex],
    ],
  };
  const db = supabasePruneDb({ url: URL_, anonKey: ANON, token: PRUNE, chainId: CHAIN, escrow: ESCROW, minAgeSeconds: 86_400, fetch: viaRest });
  const dry = await pruneEnvelopes({ db, orders, chainId: CHAIN, dryRun: true });
  assert.equal(dry.junk, 1);
  assert.equal(count(), 4);
  const r = await pruneEnvelopes({ db, orders, chainId: CHAIN });
  assert.deepEqual(r, { candidates: 3, orders: 2, junk: 1, deleted: 1, foreignDeleted: 0, foreign: [], dryRun: false });
  assert.equal(count(`commitment = '${hex(12)}'`), 0);
  assert.equal(count(), 3);
  assert.equal(psql("select count(*) from veilstop_private.rate_hits where bucket = 'old'"), "0", "old rate windows are cleared");
});

test("pruneEnvelopes --foreign end to end: a foreign escrow without code is cleared, one with orders keeps the rows they use", async () => {
  psql("delete from public.order_envelopes");
  const gone = owner(997);
  const live = owner(996);
  psql(`insert into public.order_envelopes (chain_id, escrow, owner, commitment, envelope, created_at) values
    (${CHAIN}, '${gone}', '${owner(1)}', '${hex(21)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${live}', '${owner(1)}', '${hex(22)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${live}', '${owner(1)}', '${hex(23)}', '${JSON.stringify(ENVELOPE)}', now() - interval '2 days'),
    (${CHAIN}, '${live}', '${owner(1)}', '${hex(24)}', '${JSON.stringify(ENVELOPE)}', now() - interval '3 hours')`);
  const zero = `0x${"0".repeat(64)}` as Hex;
  const orders: OrderSource = { chainId: async () => CHAIN, nextOrderId: async () => 1n, commitments: async () => [] };
  const foreignOrders = (e: string) => ({
    hasCode: async () => e === live,
    nextOrderId: async () => 2n,
    commitments: async () => [[hex(22) as Hex, zero] as [Hex, Hex]],
  });
  const db = supabasePruneDb({ url: URL_, anonKey: ANON, token: PRUNE, chainId: CHAIN, escrow: ESCROW, minAgeSeconds: 3600, fetch: viaRest });
  const dry = await pruneEnvelopes({ db, orders, chainId: CHAIN, dryRun: true, keepEscrows: [ESCROW], foreignOrders });
  assert.deepEqual(dry.foreign.map((f) => [f.escrow, f.state, f.junk]), [[live, "checked", 1], [gone, "no_code", 1]]);
  assert.equal(count(), 4);
  const r = await pruneEnvelopes({ db, orders, chainId: CHAIN, keepEscrows: [ESCROW], foreignOrders });
  assert.equal(r.foreignDeleted, 2);
  assert.equal(count(`commitment = '${hex(22)}'`), 1, "a row an order on the foreign escrow uses survives");
  assert.equal(count(`commitment = '${hex(24)}'`), 1, "a foreign row younger than a day survives");
  assert.equal(count(), 2);
});
