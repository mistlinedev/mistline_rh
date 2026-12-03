import { envelopeKeyVersion, kindFitsSide, openOrder, type OrderStore } from "@veilstop/shared";
import { zeroHash, type Address, type Hex } from "viem";

import type { LegSecret, MarketView, TrackedOrder } from "./decide.ts";
import type { FeedReader } from "./feed-history.ts";

/** Escrow Status enum. */
export const STATUS_OPEN = 1;
/** New order ids read per sync, so a lying nextOrderId cannot make one sync allocate millions. */
export const MAX_NEW_PER_SYNC = 500n;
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
 * Tracks open escrow orders and decrypts their legs. Orders are discovered by walking order IDs
 * up to nextOrderId, so no log indexing is needed. Decrypted legs stay in this process only.
 */
export class OrderBook {
  readonly #o: Required<Omit<OrderBookOptions, "keyRetryMs" | "now">> & { keyRetryMs: number; now: () => number };
  readonly #orders = new Map<bigint, TrackedOrder>();
  readonly #keyAttempt = new Map<bigint, { count: number; retryAt: number }>();
  #next = 1n;
  closed = 0;
  /** Orders dropped because chain time passed their expiry. */
  expired = 0;

  constructor(options: OrderBookOptions) {
    this.#o = { keyRetryMs: 30_000, now: Date.now, ...options };
  }

  open(): TrackedOrder[] {
    return [...this.#orders.values()];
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
   * Picks up new orders and drops closed ones, without asking the store. New ids are read at most
   * MAX_NEW_PER_SYNC at a time, and the scan position moves only after a read returned every one of
   * them, so a failed or short read is retried on the next sync instead of skipping orders. With
   * `nowSec` (chain time), orders past their expiry are dropped too: the escrow refuses to execute
   * once block.timestamp > expiry, and the expiry never changes.
   */
  async refresh(nowSec?: bigint): Promise<void> {
    const next = await this.#o.reader.nextOrderId();
    const ids = [...this.#orders.keys()];
    const end = next - this.#next > MAX_NEW_PER_SYNC ? this.#next + MAX_NEW_PER_SYNC : next;
    for (let id = this.#next; id < end; id++) ids.push(id);
    if (ids.length === 0) return;

    const orders = await this.#o.reader.getOrders(ids);
    if (orders.length !== ids.length || orders.some((o) => o === undefined)) {
      throw new Error(`getOrders returned ${orders.length} orders for ${ids.length} ids`);
    }
    const firstNew = this.#next;
    if (end > this.#next) this.#next = end;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const o = orders[i];
      if (o.status !== STATUS_OPEN) {
        this.forget(id);
        continue;
      }
      if (nowSec !== undefined && nowSec > o.expiry) {
        if (this.#orders.delete(id) || id >= firstNew) this.expired++;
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
