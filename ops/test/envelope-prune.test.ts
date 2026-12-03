import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash, type Hex } from "viem";
import { robinhoodMainnet, robinhoodTestnet, veilstopEscrowAbi } from "@veilstop/shared";

import {
  deploymentEscrows,
  escrowReadAbi,
  PUBLIC_RPCS,
  pruneEnvelopes,
  supabasePruneDb,
  type Candidate,
  type ForeignEscrowSource,
  type OrderSource,
  type PruneDb,
} from "../src/envelope-prune.ts";

const c = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

const MAIN = "0x6fec7a7e0c5f8d3827fa21bf556792a7c7e4e2a8";

/**
 * In-memory database with rows (id, commitment) on the main escrow, plus optional rows under other
 * escrows. Records the calls in order.
 */
function fakeDb(rows: Candidate[], others: Record<string, Candidate[]> = {}) {
  const log: string[] = [];
  const deleted: number[] = [];
  const all: Record<string, Candidate[]> = { [MAIN]: rows, ...others };
  const db: PruneDb = {
    async candidates(after, limit, escrow) {
      log.push(escrow ? `candidates ${escrow} ${after}` : `candidates ${after}`);
      return (all[escrow ?? MAIN] ?? []).filter((r) => r.id > after && !deleted.includes(r.id)).slice(0, limit);
    },
    async prune(ids, escrow) {
      log.push(escrow ? `prune ${escrow} ${ids.length}` : `prune ${ids.length}`);
      deleted.push(...ids);
      return ids.length;
    },
    async escrows() {
      log.push("escrows");
      return Object.entries(all)
        .filter(([, r]) => r.length)
        .map(([escrow, r]) => ({ escrow, rows: r.length }));
    },
  };
  return { db, log, deleted };
}

function fakeForeign(chain: Record<string, { code: boolean; orders?: Array<[Hex, Hex]>; broken?: boolean }>, log: string[] = []) {
  return (escrow: string): ForeignEscrowSource => {
    const e = chain[escrow] ?? { code: false };
    return {
      async hasCode() {
        log.push(`code ${escrow}`);
        return e.code;
      },
      async nextOrderId() {
        log.push(`next ${escrow}`);
        if (e.broken) throw new Error("execution reverted");
        return BigInt((e.orders ?? []).length + 1);
      },
      async commitments(ids) {
        return ids.map((id) => (e.orders ?? [])[Number(id) - 1]);
      },
    };
  };
}

function fakeChain(orders: Array<[Hex, Hex]>, chainId = 46630, log: string[] = []): OrderSource {
  return {
    async chainId() {
      log.push("chainId");
      return chainId;
    },
    async nextOrderId() {
      log.push("nextOrderId");
      return BigInt(orders.length + 1);
    },
    async commitments(ids) {
      log.push(`orders ${ids.length}`);
      return ids.map((id) => orders[Number(id) - 1]);
    },
  };
}

test("deletes only rows whose commitment is in no order, bracket legs and case included", async () => {
  const rows = [
    { id: 1, commitment: c(1) },
    { id: 2, commitment: c(99) },
    { id: 3, commitment: c(2).toUpperCase().replace("0X", "0x") },
    { id: 4, commitment: c(3) },
    { id: 5, commitment: c(1) },
  ];
  const { db, deleted } = fakeDb(rows);
  const r = await pruneEnvelopes({ db, orders: fakeChain([[c(1), zeroHash], [c(4), c(2)]]), chainId: 46630 });
  assert.deepEqual(deleted.sort(), [2, 4]);
  assert.deepEqual(r, { candidates: 5, orders: 2, junk: 2, deleted: 2, foreignDeleted: 0, foreign: [], dryRun: false });
});

test("reads the candidate rows before the chain, so an order created meanwhile is seen", async () => {
  const log: string[] = [];
  const inner = fakeDb([{ id: 1, commitment: c(1) }]);
  const db: PruneDb = {
    candidates: async (a, l) => {
      log.push("candidates");
      return inner.db.candidates(a, l);
    },
    prune: async (ids) => {
      log.push("prune");
      return inner.db.prune(ids);
    },
    escrows: inner.db.escrows,
  };
  await pruneEnvelopes({ db, orders: fakeChain([[c(1), zeroHash]], 46630, log), chainId: 46630 });
  assert.deepEqual(log, ["candidates", "chainId", "nextOrderId", "orders 1"]);
  assert.deepEqual(inner.deleted, []);
});

test("pages through candidates by id", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i * 2 + 1, commitment: c(1000 + i) }));
  const { db, log, deleted } = fakeDb(rows);
  const r = await pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, pageSize: 10 });
  assert.deepEqual(log.filter((l) => l.startsWith("candidates")), ["candidates 0", "candidates 19", "candidates 39"]);
  assert.equal(r.candidates, 25);
  assert.equal(deleted.length, 25);
});

test("a dry run deletes nothing", async () => {
  const { db, deleted, log } = fakeDb([{ id: 1, commitment: c(5) }]);
  const r = await pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, dryRun: true, keepEscrows: [MAIN], foreignOrders: fakeForeign({}) });
  assert.equal(r.junk, 1);
  assert.equal(r.deleted, 0);
  assert.deepEqual(deleted, []);
  assert.ok(!log.some((l) => l.startsWith("prune")));
});

test("refuses to delete when the RPC serves another chain, on a short read, or over the row limit", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, commitment: c(500 + i) }));
  const a = fakeDb(rows);
  await assert.rejects(pruneEnvelopes({ db: a.db, orders: fakeChain([], 4663), chainId: 46630 }), /serves chain 4663/);
  const short: OrderSource = { ...fakeChain([[c(1), zeroHash]]), commitments: async () => [] };
  await assert.rejects(pruneEnvelopes({ db: a.db, orders: short, chainId: 46630 }), /read 0 orders for 1 ids/);
  await assert.rejects(pruneEnvelopes({ db: a.db, orders: fakeChain([]), chainId: 46630, maxDelete: 5 }), /over the limit of 5/);
  assert.deepEqual(a.deleted, []);
  const forced = await pruneEnvelopes({ db: a.db, orders: fakeChain([]), chainId: 46630, maxDelete: 5, force: true });
  assert.equal(forced.deleted, 6);
  const bad: PruneDb = { ...a.db, candidates: async () => [{ id: 3, commitment: c(1) }, { id: 2, commitment: c(1) }] };
  await assert.rejects(pruneEnvelopes({ db: bad, orders: fakeChain([]), chainId: 46630 }), /ids must rise/);
});

const GONE = "0x00000000000000000000000000000000000000a1";
const LIVE = "0x00000000000000000000000000000000000000b2";
const RETIRED = "0x00000000000000000000000000000000000000c3";
const BROKEN = "0x00000000000000000000000000000000000000d4";

test("foreign escrows are left alone unless asked", async () => {
  const { db, log, deleted } = fakeDb([], { [GONE]: [{ id: 50, commitment: c(50) }] });
  const r = await pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630 });
  assert.deepEqual(r.foreign, []);
  assert.deepEqual(deleted, []);
  assert.ok(!log.includes("escrows"));
});

test("--foreign reads each foreign escrow on chain and deletes only rows no order there uses", async () => {
  const others = {
    [GONE]: [{ id: 50, commitment: c(50) }, { id: 51, commitment: c(51) }],
    [LIVE]: [{ id: 60, commitment: c(60) }, { id: 61, commitment: c(61) }, { id: 62, commitment: c(62) }],
    [RETIRED]: [{ id: 70, commitment: c(70) }],
  };
  const chainLog: string[] = [];
  const foreignOrders = fakeForeign({ [LIVE]: { code: true, orders: [[c(60), zeroHash], [c(9), c(62)]] }, [RETIRED]: { code: true, broken: true } }, chainLog);
  const { db, deleted, log } = fakeDb([{ id: 1, commitment: c(1) }], others);

  const dry = await pruneEnvelopes({ db, orders: fakeChain([[c(1), zeroHash]]), chainId: 46630, dryRun: true, keepEscrows: [MAIN.toUpperCase().replace("0X", "0x"), RETIRED], foreignOrders });
  assert.deepEqual(deleted, [], "a dry run deletes nothing");
  assert.deepEqual(dry.foreign, [
    { escrow: GONE, rows: 2, state: "no_code", orders: 0, junk: 2, deleted: 0 },
    { escrow: LIVE, rows: 3, state: "checked", orders: 2, junk: 1, deleted: 0 },
  ], "the dry run lists every affected escrow with its decision");
  assert.ok(!chainLog.includes(`code ${RETIRED}`), "a kept escrow is never read or touched");
  assert.ok(log.indexOf("escrows") < log.indexOf("chainId") || !log.includes("chainId"));

  const r = await pruneEnvelopes({ db, orders: fakeChain([[c(1), zeroHash]]), chainId: 46630, keepEscrows: [MAIN, RETIRED], foreignOrders });
  assert.deepEqual(deleted.sort((a, b) => a - b), [50, 51, 61]);
  assert.equal(r.foreignDeleted, 3);
  assert.deepEqual(r.foreign.map((f) => [f.escrow, f.deleted]), [[GONE, 2], [LIVE, 1]]);
  assert.ok(log.includes(`prune ${GONE} 2`) && log.includes(`prune ${LIVE} 1`));
});

test("--foreign refuses an escrow with code whose orders cannot be read, and counts foreign rows in the limit", async () => {
  const { db, deleted } = fakeDb([{ id: 1, commitment: c(1) }], { [BROKEN]: [{ id: 80, commitment: c(80) }], [GONE]: Array.from({ length: 5 }, (_, i) => ({ id: 90 + i, commitment: c(90 + i) })) });
  const broken = fakeForeign({ [BROKEN]: { code: true, broken: true } });
  await assert.rejects(pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, keepEscrows: [MAIN], foreignOrders: broken }), /has code but its orders could not be read/);
  await assert.rejects(pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, keepEscrows: [MAIN], foreignOrders: broken, dryRun: true }), /refusing to prune it/);
  assert.deepEqual(deleted, [], "nothing is deleted, not even the main escrow's junk");
  const fine = fakeForeign({ [BROKEN]: { code: true, orders: [[c(80), zeroHash]] } });
  await assert.rejects(pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, keepEscrows: [MAIN], foreignOrders: fine, maxDelete: 5 }), /6 rows to delete is over the limit of 5/);
  assert.deepEqual(deleted, []);
  await assert.rejects(pruneEnvelopes({ db, orders: fakeChain([]), chainId: 46630, keepEscrows: [MAIN] }), /needs foreignOrders/);
});

test("supabasePruneDb speaks PostgREST RPC with the prune token and the grace period", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const answers: unknown[] = [[{ id: 7, commitment: c(7) }, { id: "8", commitment: c(8) }], 2, [{ escrow: "0xABC", row_count: "4" }], [], 1];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify(answers.shift()), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const escrow = "0xABCDEF0000000000000000000000000000000001";
  const db = supabasePruneDb({ url: "https://x.supabase.co/", anonKey: "anon", token: "p".repeat(40), chainId: 46630, escrow, minAgeSeconds: 7200, fetch });
  assert.deepEqual(await db.candidates(5, 100), [{ id: 7, commitment: c(7) }, { id: 8, commitment: c(8) }]);
  assert.equal(await db.prune([7, 8]), 2);
  assert.deepEqual(await db.escrows(), [{ escrow: "0xabc", rows: 4 }]);
  assert.deepEqual(await db.candidates(0, 10, "0xDEF"), []);
  assert.equal(await db.prune([9], "0xDEF"), 1);
  assert.deepEqual(calls.map((x) => x.url), [
    "https://x.supabase.co/rest/v1/rpc/envelope_prune_candidates",
    "https://x.supabase.co/rest/v1/rpc/envelope_prune",
    "https://x.supabase.co/rest/v1/rpc/envelope_prune_escrows",
    "https://x.supabase.co/rest/v1/rpc/envelope_prune_candidates",
    "https://x.supabase.co/rest/v1/rpc/envelope_prune",
  ]);
  assert.deepEqual(calls[3].body, { p_token: "p".repeat(40), p_chain_id: 46630, p_escrow: "0xdef", p_min_age_seconds: 86_400, p_after_id: 0, p_limit: 10 });
  assert.equal(calls[4].body.p_escrow, "0xdef");
  assert.equal(calls[4].body.p_min_age_seconds, 86_400);
  assert.deepEqual(calls[0].body, { p_token: "p".repeat(40), p_chain_id: 46630, p_escrow: escrow.toLowerCase(), p_min_age_seconds: 7200, p_after_id: 5, p_limit: 100 });
  assert.deepEqual(calls[1].body.p_ids, [7, 8]);
  assert.equal(calls[2].body.p_min_age_seconds, 86_400, "foreign rows wait at least a day");
  assert.equal(calls[1].body.p_min_age_seconds, 7200, "the main escrow keeps its own grace period");
  assert.equal(calls[0].headers.apikey, "anon");
  const failing = supabasePruneDb({
    url: "https://x",
    anonKey: "a",
    token: "t",
    chainId: 1,
    escrow: "0x0",
    minAgeSeconds: 1,
    fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof globalThis.fetch,
  });
  await assert.rejects(failing.candidates(0, 1), /envelope_prune_candidates failed with HTTP 401/);
});

test("the inline escrow reads match the shared escrow ABI and the public RPCs match the chains", () => {
  const strip = (x: unknown): unknown => JSON.parse(JSON.stringify(x, (k, v) => (k === "internalType" ? undefined : v)));
  for (const name of ["getOrder", "nextOrderId"]) {
    const shared = veilstopEscrowAbi.find((e) => e.type === "function" && e.name === name);
    const inline = escrowReadAbi.find((e) => e.name === name);
    assert.deepEqual(strip(inline), strip(shared), name);
  }
  assert.equal(PUBLIC_RPCS[4663], robinhoodMainnet.rpcUrls.default.http[0]);
  assert.equal(PUBLIC_RPCS[46630], robinhoodTestnet.rpcUrls.default.http[0]);
});

test("deploymentEscrows names the current and every retired escrow", () => {
  const got = deploymentEscrows({
    escrow: "0xAA00000000000000000000000000000000000001",
    escrowV5: "0xbb00000000000000000000000000000000000002",
    escrowV5Block: 12,
    usdg: "0xcc00000000000000000000000000000000000003",
    escrowV6: "junk",
  });
  assert.deepEqual(got.sort(), ["0xaa00000000000000000000000000000000000001", "0xbb00000000000000000000000000000000000002"]);
});
