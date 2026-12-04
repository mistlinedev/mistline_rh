import { envelopeKeyVersion, kindFitsSide, openOrder, type OrderStore } from "@veilstop/shared";
import { zeroHash, type Address, type Hex } from "viem";

import type { LegSecret, MarketView, TrackedOrder } from "./decide.ts";
import type { FeedReader } from "./feed-history.ts";

/** Escrow Status enum. */
export const STATUS_OPEN = 1;
/**
 * New order ids read per sync, so a lying nextOrderId cannot make one sync allocate millions. The cap
 * keeps the NEWEST ids (audit F9-01): ids it leaves out go to the backfill, which walks them downward.
 */
export const MAX_NEW_PER_SYNC = 500n;
/** Older ids the backfill reads per sync, newest first, after a start or after a capped jump of nextOrderId. */
export const BACKFILL_PER_SYNC = 2000n;
/**
 * The escrow's MAX_ORDER_DURATION (365 days). An order's expiry is at most createdAt plus this, and
 * createdAt never decreases with the id, so once chain time is past createdAt plus this for one order,
 * that order and every lower id are past their expiry and can never execute.
 */
export const MAX_ORDER_DURATION_SEC = 365n * 24n * 60n * 60n;
/** Longest wait between the first store lookups for an order whose ciphertext is still missing. */
export const MAX_KEY_RETRY_MS = 15 * 60_000;
/** Misses after which a missing ciphertext is looked up only once an hour. */
export const KEY_MISSES_BEFORE_SLOW = 4;
/** Wait between lookups once an order has missed KEY_MISSES_BEFORE_SLOW times. */
export const SLOW_KEY_RETRY_MS = 60 * 60_000;

export interface EscrowOrder {
  owner: Address;
  expiry: bigint;
  status: number;
  /** True when the order escrows USDG to buy `token`. */
  buy: boolean;
  token: Address;
  createdAt: bigint;
  maxSlippageBps: number;
  startFeed: Address;
  startRound: bigint;
  amount: bigint;
  commitmentA: Hex;
  commitmentB: Hex;
}

/** What the order book reads from the chain. The live version uses multicall, tests use a fake. */
export interface EscrowReader extends FeedReader {
  nextOrderId(): Promise<bigint>;
  getOrders(ids: readonly bigint[]): Promise<EscrowOrder[]>;
  marketStatus(token: Address): Promise<MarketView>;
  /** The Chainlink feed the escrow reads for a token. */
  marketFeed(token: Address): Promise<Address>;
  /** The market's priceScale, which turns a Stock Token amount times the feed price into USDG. */
  marketPriceScale(token: Address): Promise<bigint>;
}

/** Catch-up progress of the id scan, for /status. Ids are decimal strings. */
export interface ScanStatus {
  /** nextOrderId at the last sync, null before the first one. */
  nextOrderId: string | null;
  /** The next id the forward scan reads. Every id from here up to nextOrderId is unread. */
  top: string;
  /** The backfill reads ids below this one next, null when nothing is left to backfill. */
  backfillDownTo: string | null;
  /** Ids below `top` not read yet. */
  backfillLeft: string;
  /** True once every id below nextOrderId has been read at least once. */
  caughtUp: boolean;
}

export interface OrderBookOptions {
  reader: EscrowReader;
  store: OrderStore;
  chainId: number;
  escrow: Address;
  /**
   * The order private key of a version (audit F-08), undefined when the agent has not loaded that
   * version yet. Envelopes without a version are version 1.
   */
  orderKey: (version: number) => CryptoKey | undefined;
  /** First wait between attempts to find a missing ciphertext. */
  keyRetryMs?: number;
  now?: () => number;
}

/**
 * Tracks open escrow orders and decrypts their legs. Orders are discovered by reading order IDs
 * below nextOrderId, so no log indexing is needed. Decrypted legs stay in this process only.
 *
 * Ids above the last seen top are read every sync, newest first (audit F9-01). Ids the per sync cap
 * leaves out, all ids below nextOrderId at the first sync included, become gaps that a backfill walks
 * downward, BACKFILL_PER_SYNC per sync, so a fresh process sees the newest orders at once however many
 * ids the escrow holds.
 */
export class OrderBook {
  readonly #o: Required<Omit<OrderBookOptions, "keyRetryMs" | "now">> & { keyRetryMs: number; now: () => number };
  readonly #orders = new Map<bigint, TrackedOrder>();
  readonly #keyAttempt = new Map<bigint, { count: number; retryAt: number }>();
  /** The next id the forward scan reads. */
  #next = 1n;
  /** Unread id ranges [lo, hi) below #next, highest first. The backfill reads each from hi downward. */
  #gaps: { lo: bigint; hi: bigint }[] = [];
  #lastNextOrderId: bigint | null = null;
  closed = 0;
  /** Orders dropped because chain time passed their expiry. */
  expired = 0;

  constructor(options: OrderBookOptions) {
    this.#o = { keyRetryMs: 30_000, now: Date.now, ...options };
  }

  /** Catch-up progress of the id scan. */
  scan(): ScanStatus {
    const left = this.#gaps.reduce((sum, g) => sum + (g.hi - g.lo), 0n);
    const caughtUp = this.#lastNextOrderId !== null && this.#gaps.length === 0 && this.#next >= this.#lastNextOrderId;
    return {
      nextOrderId: this.#lastNextOrderId === null ? null : this.#lastNextOrderId.toString(),
      top: this.#next.toString(),
      backfillDownTo: this.#gaps.length === 0 ? null : this.#gaps[0].hi.toString(),
      backfillLeft: left.toString(),
      caughtUp,
    };
  }

  /** Open orders, lowest id first, whatever order the scan found them in. */
  open(): TrackedOrder[] {
    return [...this.#orders.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Drops an order the agent has just executed, before the next sync sees it closed. */
  forget(id: bigint): void {
    if (this.#orders.delete(id)) this.closed++;
    this.#keyAttempt.delete(id);
  }

  /** Picks up new orders, drops closed and expired ones, then fills in missing legs. */
  async sync(nowSec?: bigint): Promise<void> {
    await this.refresh(nowSec);
    await this.loadLegs();
  }

  /**
   * Picks up new orders and drops closed ones, without asking the store. Ids above the scan top are
   * read newest first, at most MAX_NEW_PER_SYNC, and older unread ids at most BACKFILL_PER_SYNC, also
   * newest first. Every scan position moves only after a read returned every requested order, so a
   * failed or short read is retried on the next sync instead of skipping orders. With `nowSec` (chain
   * time), orders past their expiry are dropped too: the escrow refuses to execute once
   * block.timestamp > expiry, and the expiry never changes. The backfill also stops early at an order
   * created more than MAX_ORDER_DURATION_SEC ago, since no id at or below it can still execute.
   */
  async refresh(nowSec?: bigint): Promise<void> {
    const next = await this.#o.reader.nextOrderId();
    this.#lastNextOrderId = next;
    const ids = [...this.#orders.keys()];
    const fresh = new Set<bigint>();

    // Forward: the newest ids above the top. Ids the cap leaves out become a gap for the backfill.
    const from = next - this.#next > MAX_NEW_PER_SYNC ? next - MAX_NEW_PER_SYNC : this.#next;
    for (let id = next - 1n; id >= from; id--) {
      ids.push(id);
      fresh.add(id);
    }
    const newGap = from > this.#next ? { lo: this.#next, hi: from } : undefined;

    // Backfill: walk the gaps downward, the highest gap first, within its own budget.
    const gaps = newGap ? [newGap, ...this.#gaps] : [...this.#gaps];
    const backfill: { gap: number; ids: bigint[] }[] = [];
    let budget = BACKFILL_PER_SYNC;
    for (let g = 0; g < gaps.length && budget > 0n; g++) {
      const part: bigint[] = [];
      for (let id = gaps[g].hi - 1n; id >= gaps[g].lo && budget > 0n; id--, budget--) {
        part.push(id);
        ids.push(id);
        fresh.add(id);
      }
      backfill.push({ gap: g, ids: part });
    }
    if (ids.length === 0) return;

    const orders = await this.#o.reader.getOrders(ids);
    if (orders.length !== ids.length || orders.some((o) => o === undefined)) {
      throw new Error(`getOrders returned ${orders.length} orders for ${ids.length} ids`);
    }
    // Audit F10-07: the escrow never sets an order back to None and never deletes one, so an id below
    // nextOrderId that reads as None means this read saw an older state than the nextOrderId read (or
    // nextOrderId was wrong). Nothing moves, the next sync reads again.
    const unwritten = ids.filter((_, i) => !(orders[i].status >= STATUS_OPEN));
    if (unwritten.length > 0) {
      const lowest = unwritten.reduce((m, id) => (id < m ? id : m));
      throw new Error(`getOrders returned ${unwritten.length} unwritten orders below nextOrderId ${next} (lowest id ${lowest}), the reads disagree`);
    }
    const byId = new Map<bigint, EscrowOrder>();
    for (let i = 0; i < ids.length; i++) byId.set(ids[i], orders[i]);

    // Every requested order is in hand, so the positions move now.
    if (next > this.#next) this.#next = next;
    let stopAt: number | undefined;
    for (const { gap, ids: part } of backfill) {
      const last = part[part.length - 1];
      gaps[gap] = { lo: gaps[gap].lo, hi: last };
      if (nowSec !== undefined && stopAt === undefined && part.some((id) => tooOld(byId.get(id)!, nowSec))) stopAt = gap;
    }
    // Ids at or below an order created more than MAX_ORDER_DURATION_SEC ago are all expired, in this gap and every lower one.
    this.#gaps = (stopAt === undefined ? gaps : gaps.slice(0, stopAt)).filter((g) => g.hi > g.lo);

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const o = orders[i];
      if (o.status !== STATUS_OPEN) {
        this.forget(id);
        continue;
      }
      if (nowSec !== undefined && nowSec > o.expiry) {
        if (this.#orders.delete(id) || fresh.has(id)) this.expired++;
        this.#keyAttempt.delete(id);
        continue;
      }
      if (!this.#orders.has(id)) {
        this.#orders.set(id, {
          id,
          owner: o.owner,
          buy: o.buy,
          token: o.token,
          amount: o.amount,
          expiry: o.expiry,
          createdAt: o.createdAt,
          maxSlippageBps: o.maxSlippageBps,
          startFeed: o.startFeed,
          startRound: o.startRound,
          commitmentA: o.commitmentA,
          commitmentB: o.commitmentB,
          legs: [],
        });
      }
    }
  }

  /**
   * Looks up the missing legs of every order whose next attempt is due, in one batched store call.
   * Each miss doubles the order's wait from keyRetryMs, and after KEY_MISSES_BEFORE_SLOW misses it is
   * looked up only once an hour, so orders without a valid row (a lost upload, or a griefer's random
   * commitment) cost almost nothing. A store outage does not count as a miss. Returns the orders that
   * gained a leg.
   */
  async loadLegs(): Promise<TrackedOrder[]> {
    const now = this.#o.now();
    const due: { order: TrackedOrder; missing: Hex[] }[] = [];
    for (const order of this.#orders.values()) {
      const wanted = [order.commitmentA, order.commitmentB].filter((c) => c !== zeroHash).map((c) => c.toLowerCase() as Hex);
      const missing = wanted.filter((c) => !order.legs.some((l) => l.commitment === c));
      if (missing.length === 0) continue;
      const attempt = this.#keyAttempt.get(order.id);
      if (attempt !== undefined && now < attempt.retryAt) continue;
      due.push({ order, missing });
    }
    if (due.length === 0) return [];

    let rows: Awaited<ReturnType<OrderStore["byCommitmentsBatch"]>>;
    try {
      rows = await this.#o.store.byCommitmentsBatch(this.#o.chainId, this.#o.escrow, [...new Set(due.flatMap((d) => d.missing))]);
    } catch {
      // A store outage must not stop orders whose legs are already in memory. Retry after the first wait.
      for (const { order } of due) {
        const attempt = this.#keyAttempt.get(order.id);
        this.#keyAttempt.set(order.id, { count: attempt?.count ?? 0, retryAt: now + this.#o.keyRetryMs });
      }
      return [];
    }
    const byCommitment = new Map<string, typeof rows>();
    for (const row of rows) byCommitment.set(row.commitment, [...(byCommitment.get(row.commitment) ?? []), row]);

    const gained: TrackedOrder[] = [];
    for (const { order, missing } of due) {
      const before = order.legs.length;
      const ctx = { chainId: this.#o.chainId, escrow: this.#o.escrow, owner: order.owner, token: order.token, amount: order.amount, expiry: order.expiry };
      for (const commitment of missing) {
        for (const row of byCommitment.get(commitment) ?? []) {
          if (order.legs.some((l) => l.commitment === row.commitment)) break;
          try {
            const key = this.#o.orderKey(envelopeKeyVersion(row.envelope));
            if (!key) continue;
            const { params, salt } = await openOrder(key, ctx, row.commitment, row.envelope);
            // A leg whose kind does not fit the order's side can never execute, the escrow reverts it.
            if (!kindFitsSide(params.kind, order.buy)) continue;
            // Nor can a leg above the slippage limit stored with the order, which never changes.
            if (params.slippageBps > order.maxSlippageBps) continue;
            const leg: LegSecret = { commitment: row.commitment, params, salt };
            order.legs.push(leg);
          } catch {
            // Junk, a row for another order, or a wrong key. Try the next row.
          }
        }
      }
      if (order.legs.length > before) gained.push(order);
      if (missing.every((c) => order.legs.some((l) => l.commitment === c))) {
        this.#keyAttempt.delete(order.id);
        continue;
      }
      const count = (this.#keyAttempt.get(order.id)?.count ?? 0) + 1;
      const wait = count >= KEY_MISSES_BEFORE_SLOW ? SLOW_KEY_RETRY_MS : Math.min(this.#o.keyRetryMs * 2 ** (count - 1), MAX_KEY_RETRY_MS);
      this.#keyAttempt.set(order.id, { count, retryAt: now + wait });
    }
    return gained;
  }
}

/** True for an order created more than MAX_ORDER_DURATION_SEC before `nowSec`. An id never written has createdAt 0 and never counts. */
function tooOld(o: EscrowOrder, nowSec: bigint): boolean {
  return o.createdAt > 0n && nowSec > o.createdAt + MAX_ORDER_DURATION_SEC;
}
