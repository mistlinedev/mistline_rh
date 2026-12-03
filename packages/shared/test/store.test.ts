import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, type Hex } from "viem";

import { FileOrderStore } from "../src/file-store.ts";
import { HttpEnvelopeUploader, parseEnvelopeRow, SupabaseOrderStore, type EnvelopeRow } from "../src/store.ts";
import { parseDeployment } from "../src/deployment.ts";

const commitmentA = `0x${"aa".repeat(32)}` as Hex;
const commitmentB = `0x${"bb".repeat(32)}` as Hex;
const row = (commitment: Hex, escrow = "0x00000000000000000000000000000000000E5C40"): EnvelopeRow => ({
  chainId: 46630,
  escrow: escrow as `0x${string}`,
  owner: "0x1111111111111111111111111111111111111111",
  commitment,
  envelope: { v: 1, suite: "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305", enc: "0x01", ct: "0x02" },
});

test("parseEnvelopeRow accepts a good row and lowercases the commitment", () => {
  const parsed = parseEnvelopeRow({ ...row(commitmentA), commitment: commitmentA.toUpperCase().replace("0X", "0x") });
  assert.equal(parsed.commitment, commitmentA);
  assert.equal(parsed.escrow, getAddress("0x00000000000000000000000000000000000e5c40"));
});

test("parseEnvelopeRow rejects junk", () => {
  assert.throws(() => parseEnvelopeRow(null));
  assert.throws(() => parseEnvelopeRow({ ...row(commitmentA), chainId: "46630" }));
  assert.throws(() => parseEnvelopeRow({ ...row(commitmentA), commitment: "0x1234" }));
  assert.throws(() => parseEnvelopeRow({ ...row(commitmentA), escrow: "nope" }));
  assert.throws(() => parseEnvelopeRow({ ...row(commitmentA), envelope: { enc: "zz", ct: "0x00" } }));
});

test("file store filters by chain, escrow and commitment and skips bad lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veilstop-store-"));
  const path = join(dir, "orders.jsonl");
  const store = new FileOrderStore(path);
  assert.deepEqual(await store.byCommitments(46630, row(commitmentA).escrow, [commitmentA]), []);
  await store.put(row(commitmentA));
  await store.put(row(commitmentA));
  await store.put(row(commitmentB));
  await store.put(row(commitmentA, "0x2222222222222222222222222222222222222222"));
  await appendFile(path, "not json\n{\"chainId\":1}\n");
  const found = await store.byCommitments(46630, row(commitmentA).escrow, [commitmentA]);
  assert.equal(found.length, 2);
  const both = await store.byCommitments(46630, row(commitmentA).escrow, [commitmentA, commitmentB]);
  assert.equal(both.length, 3);
});

test("file store refuses to write a malformed row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veilstop-store-"));
  const store = new FileOrderStore(join(dir, "orders.jsonl"));
  await assert.rejects(store.put({ ...row(commitmentA), commitment: "0x00" as Hex }));
});

test("supabase store speaks PostgREST and drops junk rows", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "POST") return new Response(null, { status: 201 });
    return Response.json([
      { chain_id: 46630, escrow: row(commitmentA).escrow.toLowerCase(), owner: row(commitmentA).owner, commitment: commitmentA, envelope: row(commitmentA).envelope },
      { chain_id: 46630, escrow: "junk", owner: "junk", commitment: commitmentA, envelope: {} },
    ]);
  }) as typeof fetch;
  const store = new SupabaseOrderStore({ url: "https://x.supabase.co/", key: "anon", fetch: fakeFetch });

  await store.put(row(commitmentA));
  assert.equal(calls[0].url, "https://x.supabase.co/rest/v1/order_envelopes");
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.escrow, row(commitmentA).escrow.toLowerCase());
  assert.equal((calls[0].init?.headers as Record<string, string>).apikey, "anon");

  const rows = await store.byCommitments(46630, row(commitmentA).escrow, [commitmentA, commitmentB]);
  assert.equal(rows.length, 1);
  const url = new URL(calls[1].url);
  assert.equal(url.searchParams.get("commitment"), `in.(${commitmentA},${commitmentB})`);
  assert.equal(url.searchParams.get("chain_id"), "eq.46630");
  assert.deepEqual(await store.byCommitments(46630, row(commitmentA).escrow, []), []);
});

test("supabase store surfaces HTTP errors without the body", async () => {
  const store = new SupabaseOrderStore({
    url: "https://x.supabase.co",
    key: "k",
    fetch: (async () => new Response("secret detail", { status: 401 })) as typeof fetch,
  });
  await assert.rejects(store.put(row(commitmentA)), /HTTP 401$/);
  await assert.rejects(store.byCommitments(46630, row(commitmentA).escrow, [commitmentA]), /HTTP 401$/);
  await assert.rejects(store.byCommitmentsBatch(46630, row(commitmentA).escrow, [commitmentA]), /HTTP 401$/);
});

/** A small PostgREST over an in-memory table: eq on chain_id and escrow, in on commitment, gt on id, order by id, limit. */
function fakePostgrest(table: Array<{ id: number; chain_id: number; escrow: string; owner: string; commitment: string; envelope: unknown }>) {
  const urls: string[] = [];
  const fakeFetch = (async (url: string) => {
    urls.push(url);
    const q = new URL(url).searchParams;
    const list = q.get("commitment")!.replace(/^in\.\(|\)$/g, "").split(",");
    const after = q.has("id") ? Number(q.get("id")!.replace(/^gt\./, "")) : 0;
    const rows = table
      .filter((r) => `eq.${r.chain_id}` === q.get("chain_id") && `eq.${r.escrow}` === q.get("escrow") && list.includes(r.commitment) && r.id > after)
      .sort((x, y) => x.id - y.id)
      .slice(0, Number(q.get("limit")));
    return Response.json(rows);
  }) as typeof fetch;
  return { fetch: fakeFetch, urls };
}

const dbRow = (id: number, commitment: Hex) => ({ id, chain_id: 46630, escrow: row(commitment).escrow.toLowerCase(), owner: row(commitment).owner, commitment, envelope: row(commitment).envelope });

test("supabase batch lookup keeps a commitment's oldest row however much junk sits under the others", async () => {
  // 250 junk rows under commitment A, uploaded before the real row of a newer order under B.
  const table = [...Array.from({ length: 250 }, (_, i) => dbRow(i + 1, commitmentA)), dbRow(251, commitmentB)];
  const pg = fakePostgrest(table);
  const store = new SupabaseOrderStore({ url: "https://x.supabase.co", key: "k", fetch: pg.fetch });

  // The single get has one row limit for all commitments, so the junk hides B.
  const single = await store.byCommitments(46630, row(commitmentA).escrow, [commitmentA, commitmentB]);
  assert.ok(!single.some((r) => r.commitment === commitmentB));

  pg.urls.length = 0;
  const batch = await store.byCommitmentsBatch(46630, row(commitmentA).escrow, [commitmentA, commitmentB, commitmentA]);
  assert.equal(batch.filter((r) => r.commitment === commitmentB).length, 1);
  assert.ok(batch.some((r) => r.commitment === commitmentA));
  // The second page leaves out A, whose oldest row the first page already showed.
  assert.equal(pg.urls.length, 2);
  const second = new URL(pg.urls[1]).searchParams;
  assert.equal(second.get("commitment"), `in.(${commitmentB})`);
  assert.equal(second.get("id"), "gt.100");
  assert.deepEqual(await store.byCommitmentsBatch(46630, row(commitmentA).escrow, []), []);
});

test("supabase batch lookup splits many commitments into short requests", async () => {
  const many = Array.from({ length: 120 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}` as Hex);
  const pg = fakePostgrest([dbRow(1, many[119])]);
  const store = new SupabaseOrderStore({ url: "https://x.supabase.co", key: "k", fetch: pg.fetch });
  const rows = await store.byCommitmentsBatch(46630, row(commitmentA).escrow, many);
  assert.equal(rows.length, 1);
  assert.equal(pg.urls.length, 3, "50 commitments per request");
  assert.ok(pg.urls.every((u) => u.length < 4_096), `longest URL ${Math.max(...pg.urls.map((u) => u.length))}`);
});

test("file store batch lookup returns what the single get returns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veilstop-store-"));
  const store = new FileOrderStore(join(dir, "orders.jsonl"));
  await store.put(row(commitmentA));
  await store.put(row(commitmentB));
  const escrow = row(commitmentA).escrow;
  assert.deepEqual(await store.byCommitmentsBatch(46630, escrow, [commitmentA, commitmentB]), await store.byCommitments(46630, escrow, [commitmentA, commitmentB]));
});

test("parseDeployment checksums addresses and requires a market", () => {
  const base = {
    network: "robinhood-testnet",
    chainId: 46630,
    deployer: "0x8d90514d72f296cbda82b5831cb2cc5670f65a81",
    agent: "0x0c4f9b0f33ffb594299a69459a0df9ff71631360",
    usdg: "0x1111111111111111111111111111111111111111",
    escrow: "0x2222222222222222222222222222222222222222",
    escrowBlock: "100",
    multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    markets: { TSLA: { token: "0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e", feed: "0x3333333333333333333333333333333333333333", pool: "0x4444444444444444444444444444444444444444", fee: 3000, stockIsToken0: false } },
  };
  const d = parseDeployment(base);
  assert.equal(d.agent, "0x0c4f9b0F33fFB594299A69459A0dF9ff71631360");
  assert.equal(d.markets.TSLA.token, "0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E");
  assert.throws(() => parseDeployment({ ...base, markets: {} }));
  assert.throws(() => parseDeployment({ ...base, escrowBlock: 100 }));
  assert.throws(() => parseDeployment({ ...base, escrow: undefined }));
});

test("audit F-08: parseEnvelopeRow accepts a valid kv and rejects a bad one", () => {
  const good = row(commitmentA);
  assert.equal(parseEnvelopeRow({ ...good, envelope: { ...good.envelope, kv: 2 } }).envelope.kv, 2);
  for (const kv of [0, "2", 1.5, 100]) {
    assert.throws(() => parseEnvelopeRow({ ...good, envelope: { ...good.envelope, kv } }), /bad order key version/);
  }
});

test("audit F-12: the HTTP uploader posts the row with lowercased keys and the Origin it is given", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"ok":true}', { status: 201 });
  }) as unknown as typeof globalThis.fetch;
  const up = new HttpEnvelopeUploader({ endpoint: "https://site.example/api/envelopes", origin: "https://site.example", fetch });
  await up.put({ ...row(commitmentA), owner: "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://site.example/api/envelopes");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Origin, "https://site.example");
  assert.equal(headers["Content-Type"], "application/json");
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(Object.keys(body), ["chainId", "escrow", "owner", "commitment", "envelope"]);
  assert.equal(body.owner, "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
  assert.equal(body.escrow, "0x00000000000000000000000000000000000e5c40");
  assert.equal(body.commitment, commitmentA);
});

test("audit F-12: the HTTP uploader surfaces the Function's message and status, and refuses reads", async () => {
  const fetch = (async () =>
    new Response('{"error":{"code":"rate_limited","message":"Too many uploads"}}', { status: 429 })) as unknown as typeof globalThis.fetch;
  const up = new HttpEnvelopeUploader({ endpoint: "/api/envelopes", fetch });
  await assert.rejects(up.put(row(commitmentA)), /HTTP 429: Too many uploads/);
  const bare = new HttpEnvelopeUploader({ endpoint: "/api/envelopes", fetch: (async () => new Response("<html>", { status: 502 })) as unknown as typeof globalThis.fetch });
  await assert.rejects(bare.put(row(commitmentA)), /^Error: Envelope upload failed with HTTP 502$/);
  await assert.rejects(up.byCommitments(), /write only/);
  await assert.rejects(up.byCommitmentsBatch(), /write only/);
});
