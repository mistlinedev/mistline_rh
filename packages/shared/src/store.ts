import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";

import { envelopeKeyVersion, type OrderEnvelope } from "./encryption.ts";

/**
 * One uploaded ciphertext. Rows are keyed by commitment, not by order ID, because the browser
 * uploads before `createOrder` returns an ID. Rows are not unique per commitment: anyone can
 * upload junk under someone else's commitment, so the agent tries every row and keeps the one
 * that decrypts and hashes to the commitment.
 */
export interface EnvelopeRow {
  chainId: number;
  escrow: Address;
  owner: Address;
  commitment: Hex;
  envelope: OrderEnvelope;
}

/** Where order ciphertexts live. Supabase in production, a local file in development. */
export interface OrderStore {
  put(row: EnvelopeRow): Promise<void>;
  /** Rows for any of `commitments` on one escrow. Untrusted input, validate before use. */
  byCommitments(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]>;
  /**
   * Rows for many commitments at once, for the agent's sync. Junk under some commitments cannot push
   * the oldest rows of another commitment out of the result: for every commitment that has rows, all
   * rows up to and including its oldest one are returned. The real upload is older than any junk
   * under the same commitment (see EnvelopeRow), so it is always in the result. Untrusted input.
   */
  byCommitmentsBatch(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]>;
}

/** Throws unless `value` has the EnvelopeRow shape. Does not prove the ciphertext is valid. */
export function parseEnvelopeRow(value: unknown): EnvelopeRow {
  const row = value as Record<string, unknown>;
  const envelope = row?.envelope as Record<string, unknown> | undefined;
  if (!row || typeof row !== "object") throw new Error("row is not an object");
  if (!Number.isInteger(row.chainId)) throw new Error("bad chainId");
  if (typeof row.escrow !== "string" || !isAddress(row.escrow, { strict: false })) throw new Error("bad escrow");
  if (typeof row.owner !== "string" || !isAddress(row.owner, { strict: false })) throw new Error("bad owner");
  if (typeof row.commitment !== "string" || !isHex(row.commitment, { strict: true }) || row.commitment.length !== 66) {
    throw new Error("bad commitment");
  }
  if (!envelope || typeof envelope !== "object") throw new Error("bad envelope");
  if (typeof envelope.enc !== "string" || !isHex(envelope.enc, { strict: true })) throw new Error("bad envelope enc");
  if (typeof envelope.ct !== "string" || !isHex(envelope.ct, { strict: true })) throw new Error("bad envelope ct");
  if (envelope.kv !== undefined) envelopeKeyVersion(envelope as { kv?: number });
  return {
    chainId: row.chainId as number,
    escrow: getAddress(row.escrow),
    owner: getAddress(row.owner),
    commitment: row.commitment.toLowerCase() as Hex,
    envelope: envelope as unknown as OrderEnvelope,
  };
}

export interface HttpUploaderOptions {
  /** The site's upload Function, for example https://mistline.tech/api/envelopes or /api/envelopes in the browser. */
  endpoint: string;
  /** Sent as the Origin header from Node, where fetch adds none. Browsers set it themselves. */
  origin?: string;
  fetch?: typeof fetch;
}

/**
 * Uploads through the site's /api/envelopes Pages Function (audit F-12), which checks the row and
 * counts it per network and per owner before it reaches Supabase. Write only: the agent reads with
 * SupabaseOrderStore and the service role key, exactly as before.
 */
export class HttpEnvelopeUploader implements OrderStore {
  readonly #endpoint: string;
  readonly #origin: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: HttpUploaderOptions) {
    this.#endpoint = options.endpoint;
    this.#origin = options.origin;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async put(row: EnvelopeRow): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.#origin) headers.Origin = this.#origin;
    const res = await this.#fetch(this.#endpoint, {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify({
        chainId: row.chainId,
        escrow: row.escrow.toLowerCase(),
        owner: row.owner.toLowerCase(),
        commitment: row.commitment.toLowerCase(),
        envelope: row.envelope,
      }),
    });
    if (res.ok) return;
    let message = "";
    try {
      const body = (await res.json()) as { error?: { message?: unknown } };
      if (typeof body?.error?.message === "string") message = body.error.message.slice(0, 200);
    } catch {
      // Not our Function's JSON, keep the status only.
    }
    throw new Error(`Envelope upload failed with HTTP ${res.status}${message ? `: ${message}` : ""}`);
  }

  async byCommitments(): Promise<EnvelopeRow[]> {
    throw new Error("HttpEnvelopeUploader is write only");
  }

  async byCommitmentsBatch(): Promise<EnvelopeRow[]> {
    throw new Error("HttpEnvelopeUploader is write only");
  }
}

export interface SupabaseStoreOptions {
  /** Project URL, for example https://abc.supabase.co */
  url: string;
  /** Anon key for uploads from the browser, service role key for the agent's reads. */
  key: string;
  table?: string;
  fetch?: typeof fetch;
  /** Commitments per request in byCommitmentsBatch, which keeps each URL a few KB long. */
  batchSize?: number;
  /** Rows per page in byCommitmentsBatch. */
  pageSize?: number;
}

/**
 * Supabase (PostgREST) store. The schema and row level security live in
 * `supabase/migrations/`. The anon role may insert but not read, the agent reads with the
 * service role key.
 */
export class SupabaseOrderStore implements OrderStore {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #batchSize: number;
  readonly #pageSize: number;

  constructor(options: SupabaseStoreOptions) {
    this.#base = `${options.url.replace(/\/+$/, "")}/rest/v1/${options.table ?? "order_envelopes"}`;
    this.#key = options.key;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#batchSize = options.batchSize ?? 50;
    this.#pageSize = options.pageSize ?? 100;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { apikey: this.#key, Authorization: `Bearer ${this.#key}`, ...extra };
  }

  async put(row: EnvelopeRow): Promise<void> {
    const body = {
      chain_id: row.chainId,
      escrow: row.escrow.toLowerCase(),
      owner: row.owner.toLowerCase(),
      commitment: row.commitment.toLowerCase(),
      envelope: row.envelope,
    };
    const res = await this.#fetch(this.#base, {
      method: "POST",
      headers: this.#headers({ "Content-Type": "application/json", Prefer: "return=minimal" }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Supabase insert failed with HTTP ${res.status}`);
  }

  async byCommitments(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]> {
    if (commitments.length === 0) return [];
    const list = commitments.map((c) => c.toLowerCase()).join(",");
    const query = new URLSearchParams({
      select: "chain_id,escrow,owner,commitment,envelope",
      chain_id: `eq.${chainId}`,
      escrow: `eq.${escrow.toLowerCase()}`,
      commitment: `in.(${list})`,
      order: "id.asc",
      limit: "100",
    });
    const parsed: EnvelopeRow[] = [];
    for (const r of await this.#select(query)) {
      try {
        parsed.push(
          parseEnvelopeRow({ chainId: r.chain_id, escrow: r.escrow, owner: r.owner, commitment: r.commitment, envelope: r.envelope }),
        );
      } catch {
        // Junk rows are expected, skip them.
      }
    }
    return parsed;
  }

  /**
   * Splits the commitments into requests of batchSize and pages each one by row id, oldest first.
   * After a full page, the commitments that page showed a row for are left out of the next page: every
   * row of theirs up to that id is already in hand, and the real row is their oldest. Each full page
   * drops at least one commitment, so a request needs at most one page per commitment plus one.
   */
  async byCommitmentsBatch(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]> {
    const unique = [...new Set(commitments.map((c) => c.toLowerCase()))];
    const parsed: EnvelopeRow[] = [];
    for (let i = 0; i < unique.length; i += this.#batchSize) {
      let pending = unique.slice(i, i + this.#batchSize);
      let after: number | undefined;
      while (pending.length > 0) {
        const query = new URLSearchParams({
          select: "id,chain_id,escrow,owner,commitment,envelope",
          chain_id: `eq.${chainId}`,
          escrow: `eq.${escrow.toLowerCase()}`,
          commitment: `in.(${pending.join(",")})`,
          order: "id.asc",
          limit: String(this.#pageSize),
        });
        if (after !== undefined) query.set("id", `gt.${after}`);
        const rows = await this.#select(query);
        const seen = new Set<string>();
        for (const r of rows) {
          seen.add(String(r.commitment).toLowerCase());
          try {
            parsed.push(
              parseEnvelopeRow({ chainId: r.chain_id, escrow: r.escrow, owner: r.owner, commitment: r.commitment, envelope: r.envelope }),
            );
          } catch {
            // Junk rows are expected, skip them.
          }
        }
        if (rows.length < this.#pageSize) break;
        const last = rows[rows.length - 1].id;
        if (typeof last !== "number" || !Number.isSafeInteger(last)) throw new Error("Supabase row without a numeric id");
        after = last;
        pending = pending.filter((c) => !seen.has(c));
      }
    }
    return parsed;
  }

  async #select(query: URLSearchParams): Promise<Array<Record<string, unknown>>> {
    const res = await this.#fetch(`${this.#base}?${query}`, { headers: this.#headers() });
    if (!res.ok) throw new Error(`Supabase select failed with HTTP ${res.status}`);
    return (await res.json()) as Array<Record<string, unknown>>;
  }
}
