// Scheduled cleanup of the envelope table (audit F-12). A row whose commitment is in no order on the
// escrow, once it is older than the grace period, can never be used: the browser uploads seconds
// before createOrder, and a reseal always gets a fresh salt and so a fresh commitment. Such rows are
// deleted through the token-gated database functions in
// supabase/migrations/20261202120000_envelope_upload_rpc.sql. The escrow keeps every order's
// commitments in getOrder, so no log scan is needed (same as the agent's sync).
//
// Order of reads: the candidate rows first, the chain second. Every order created before the chain
// read is then seen, so a row is only dropped when no order had used it by the time it was judged.

import { zeroHash, type Hex } from "viem";

/**
 * The two escrow reads the prune makes, inline so the VPS copy needs viem only. A test checks them
 * against the shared escrow ABI.
 */
export const escrowReadAbi = [
  { type: "function", name: "nextOrderId", inputs: [], outputs: [{ name: "", type: "uint256" }], stateMutability: "view" },
  {
    type: "function",
    name: "getOrder",
    inputs: [{ name: "orderId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "owner", type: "address" },
          { name: "expiry", type: "uint64" },
          { name: "status", type: "uint8" },
          { name: "buy", type: "bool" },
          { name: "token", type: "address" },
          { name: "createdAt", type: "uint64" },
          { name: "maxSlippageBps", type: "uint16" },
          { name: "startFeed", type: "address" },
          { name: "startRound", type: "uint80" },
          { name: "amount", type: "uint256" },
          { name: "commitmentA", type: "bytes32" },
          { name: "commitmentB", type: "bytes32" },
        ],
      },
    ],
    stateMutability: "view",
  },
] as const;

/** Public RPCs of the two Robinhood Chain networks, the default when RPC_URL is unset. */
export const PUBLIC_RPCS: Record<number, string> = {
  4663: "https://rpc.mainnet.chain.robinhood.com",
  46630: "https://rpc.testnet.chain.robinhood.com",
};

export interface Candidate {
  id: number;
  commitment: string;
}

/** The token-gated database calls the prune needs. */
export interface PruneDb {
  /**
   * Rows older than the grace period, after `afterId`, in id order. On the deployment's escrow when
   * `escrow` is unset, else on `escrow` with a grace period of at least a day.
   */
  candidates(afterId: number, limit: number, escrow?: string): Promise<Candidate[]>;
  /** Deletes those of `ids` that are still older than the grace period. Answers the count. */
  prune(ids: number[], escrow?: string): Promise<number>;
  /** Every escrow on the chain with rows older than a day, lowercase, with the row count. */
  escrows(): Promise<Array<{ escrow: string; rows: number }>>;
}

/** The escrow reads the prune needs. */
export interface OrderSource {
  chainId(): Promise<number>;
  nextOrderId(): Promise<bigint>;
  /** commitmentA and commitmentB of each id, in the order asked. */
  commitments(ids: bigint[]): Promise<Array<[Hex, Hex]>>;
}

/** The reads for an escrow the deployment does not name, on the same RPC. */
export interface ForeignEscrowSource {
  /** True when the address has contract code. */
  hasCode(): Promise<boolean>;
  nextOrderId(): Promise<bigint>;
  commitments(ids: bigint[]): Promise<Array<[Hex, Hex]>>;
}

/** What the prune decided for one foreign escrow. */
export interface ForeignEscrowResult {
  escrow: string;
  /** Rows older than a day under this escrow. */
  rows: number;
  /** "no_code": nothing deployed there, every row is junk. "checked": commitments read on chain. */
  state: "no_code" | "checked";
  orders: number;
  junk: number;
  deleted: number;
}

export interface PruneOptions {
  db: PruneDb;
  orders: OrderSource;
  /** The deployment's chain. The RPC must serve it, or nothing is deleted. */
  chainId: number;
  dryRun?: boolean;
  /** Refuse to delete more than this many rows in one run, unless `force`. Guards a wrong config. */
  maxDelete?: number;
  force?: boolean;
  /**
   * When set, rows older than a day under escrows on the same chain that are not in this list are
   * judged too. Each such escrow is read on chain with `foreignOrders` exactly like the main one, and
   * only rows whose commitment is in no order there are deleted. An escrow with code whose orders
   * cannot be read stops the run.
   */
  keepEscrows?: string[];
  foreignOrders?: (escrow: string) => ForeignEscrowSource;
  pageSize?: number;
}

export interface PruneResult {
  candidates: number;
  orders: number;
  junk: number;
  deleted: number;
  foreignDeleted: number;
  /** Per foreign escrow, listed in a dry run too. Empty without keepEscrows. */
  foreign: ForeignEscrowResult[];
  dryRun: boolean;
}

const MAX_BATCH = 1000;

async function readCandidates(db: PruneDb, pageSize: number, escrow?: string): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let after = 0;
  for (;;) {
    const page = await db.candidates(after, pageSize, escrow);
    for (const c of page) {
      if (!Number.isSafeInteger(c.id) || c.id <= after) throw new Error("candidate ids must rise");
      out.push(c);
      after = c.id;
    }
    if (page.length < pageSize) break;
  }
  return out;
}

/** Every commitment used by an order on the escrow, lowercase, and the number of orders. */
async function usedCommitments(src: Pick<OrderSource, "nextOrderId" | "commitments">, label: string): Promise<{ used: Set<string>; orders: number }> {
  const next = await src.nextOrderId();
  if (next < 1n) throw new Error(`nextOrderId of ${label} answered ${next}`);
  const ids: bigint[] = [];
  for (let id = 1n; id < next; id++) ids.push(id);
  const pairs = ids.length ? await src.commitments(ids) : [];
  if (pairs.length !== ids.length) throw new Error(`read ${pairs.length} orders for ${ids.length} ids`);
  const used = new Set<string>();
  for (const [a, b] of pairs) {
    for (const c of [a, b]) if (c && c !== zeroHash) used.add(c.toLowerCase());
  }
  return { used, orders: ids.length };
}

/**
 * Reads every candidate row, then every order's commitments, and deletes the rows no order uses.
 * With `keepEscrows` the same check runs for every other escrow on the chain that has rows.
 */
export async function pruneEnvelopes(o: PruneOptions): Promise<PruneResult> {
  const pageSize = Math.min(o.pageSize ?? MAX_BATCH, MAX_BATCH);
  const maxDelete = o.maxDelete ?? 500;
  const wantForeign = !!o.keepEscrows?.length;
  if (wantForeign && !o.foreignOrders) throw new Error("foreign prune needs foreignOrders to read the other escrows on chain");

  // Rows first, chain second, for the main escrow and every foreign one alike.
  const candidates = await readCandidates(o.db, pageSize);
  const keep = new Set((o.keepEscrows ?? []).map((e) => e.toLowerCase()));
  const foreignRows: Array<{ escrow: string; rows: number; candidates: Candidate[] }> = [];
  if (wantForeign) {
    for (const { escrow, rows } of await o.db.escrows()) {
      const e = escrow.toLowerCase();
      if (keep.has(e)) continue;
      if (!/^0x[0-9a-f]{40}$/.test(e)) throw new Error(`the table names an escrow that is not an address: ${escrow}`);
      foreignRows.push({ escrow: e, rows, candidates: await readCandidates(o.db, pageSize, e) });
    }
  }

  const served = await o.orders.chainId();
  if (served !== o.chainId) throw new Error(`the RPC serves chain ${served}, the deployment is on chain ${o.chainId}`);
  const main = await usedCommitments(o.orders, "the escrow");
  const junk = candidates.filter((c) => !main.used.has(c.commitment.toLowerCase())).map((c) => c.id);

  const foreign: Array<ForeignEscrowResult & { ids: number[] }> = [];
  for (const f of foreignRows) {
    const src = o.foreignOrders!(f.escrow);
    let used = new Set<string>();
    let orders = 0;
    let state: ForeignEscrowResult["state"] = "no_code";
    if (await src.hasCode()) {
      state = "checked";
      try {
        ({ used, orders } = await usedCommitments(src, f.escrow));
      } catch (e) {
        throw new Error(`escrow ${f.escrow} has code but its orders could not be read (${e instanceof Error ? e.message : String(e)}), refusing to prune it`);
      }
    }
    const ids = f.candidates.filter((c) => !used.has(c.commitment.toLowerCase())).map((c) => c.id);
    foreign.push({ escrow: f.escrow, rows: f.rows, state, orders, junk: ids.length, deleted: 0, ids });
  }

  const result: PruneResult = {
    candidates: candidates.length,
    orders: main.orders,
    junk: junk.length,
    deleted: 0,
    foreignDeleted: 0,
    foreign: foreign.map(({ ids: _ids, ...f }) => f),
    dryRun: !!o.dryRun,
  };
  if (o.dryRun) return result;
  const total = junk.length + foreign.reduce((n, f) => n + f.ids.length, 0);
  if (total > maxDelete && !o.force) {
    throw new Error(`${total} rows to delete is over the limit of ${maxDelete}, check the deployment and RPC, rerun with --force to proceed`);
  }
  for (let i = 0; i < junk.length; i += MAX_BATCH) result.deleted += await o.db.prune(junk.slice(i, i + MAX_BATCH));
  for (const [k, f] of foreign.entries()) {
    for (let i = 0; i < f.ids.length; i += MAX_BATCH) {
      const n = await o.db.prune(f.ids.slice(i, i + MAX_BATCH), f.escrow);
      result.foreign[k].deleted += n;
      result.foreignDeleted += n;
    }
  }
  return result;
}

export interface SupabasePruneOptions {
  url: string;
  anonKey: string;
  token: string;
  chainId: number;
  escrow: string;
  minAgeSeconds: number;
  fetch?: typeof fetch;
}

/** PruneDb over PostgREST with the anon key and the prune token. */
export function supabasePruneDb(o: SupabasePruneOptions): PruneDb {
  const base = `${o.url.replace(/\/+$/, "")}/rest/v1/rpc`;
  const send = o.fetch ?? globalThis.fetch.bind(globalThis);
  const escrow = o.escrow.toLowerCase();
  /** Rows under an escrow the deployment does not name wait at least a day. */
  const foreignAge = Math.max(o.minAgeSeconds, 86_400);
  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await send(`${base}/${name}`, {
      method: "POST",
      headers: { apikey: o.anonKey, Authorization: `Bearer ${o.anonKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_token: o.token, ...args }),
    });
    if (!res.ok) throw new Error(`${name} failed with HTTP ${res.status}`);
    return (await res.json()) as T;
  }
  return {
    async candidates(afterId, limit, other) {
      const rows = await call<Array<{ id: unknown; commitment: unknown }>>("envelope_prune_candidates", {
        p_chain_id: o.chainId,
        p_escrow: other ? other.toLowerCase() : escrow,
        p_min_age_seconds: other ? foreignAge : o.minAgeSeconds,
        p_after_id: afterId,
        p_limit: limit,
      });
      return rows.map((r) => {
        const id = typeof r.id === "string" ? Number(r.id) : r.id;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof r.commitment !== "string") throw new Error("bad candidate row");
        return { id, commitment: r.commitment };
      });
    },
    async prune(ids, other) {
      return call<number>("envelope_prune", {
        p_chain_id: o.chainId,
        p_escrow: other ? other.toLowerCase() : escrow,
        p_ids: ids,
        p_min_age_seconds: other ? foreignAge : o.minAgeSeconds,
      });
    },
    async escrows() {
      const rows = await call<Array<{ escrow: unknown; row_count: unknown }>>("envelope_prune_escrows", { p_chain_id: o.chainId, p_min_age_seconds: foreignAge });
      return rows.map((r) => {
        const n = typeof r.row_count === "string" ? Number(r.row_count) : r.row_count;
        if (typeof r.escrow !== "string" || typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error("bad escrow row");
        return { escrow: r.escrow.toLowerCase(), rows: n };
      });
    },
  };
}

/** The escrows a deployment file names: the current one and every retired escrowV<n>. */
export function deploymentEscrows(draft: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(draft)) {
    if ((k === "escrow" || /^escrowV\d+$/.test(k)) && typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) out.add(v.toLowerCase());
  }
  return [...out];
}
