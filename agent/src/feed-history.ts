import type { Address } from "viem";

/** One Chainlink round as the escrow reads it. */
export interface Round {
  roundId: bigint;
  answer: bigint;
  updatedAt: bigint;
}

/** What the history reads from the chain. The live version uses multicall, tests use a fake. */
export interface FeedReader {
  latestRound(feed: Address): Promise<Round>;
  /** Unknown rounds (reverts, zero answer or zero time) come back as undefined. */
  rounds(feed: Address, ids: readonly bigint[]): Promise<(Round | undefined)[]>;
}

/** The round a trailing stop measures from. */
export interface Peak {
  roundId: bigint;
  price: bigint;
}

/** "loading" while the history does not reach back to the order yet, null when no round counts yet. */
export type PeakState = Peak | "loading" | null;

/** What an escrow order stores to anchor its peak: the feed and its latest round at creation. */
export interface PeakAnchor {
  createdAt: bigint;
  startFeed: Address;
  startRound: bigint;
}

/** Chainlink proxies keep the phase in the top bits and the aggregator round in the low 64 bits. */
const AGGREGATOR_ROUND_MASK = (1n << 64n) - 1n;
const phaseOf = (roundId: bigint) => roundId >> 64n;

export interface FeedHistoryOptions {
  /** Rounds per multicall. */
  batch?: number;
  /** Rounds read backward per sync, so a long backfill spreads over several ticks. */
  maxBackfillPerSync?: number;
}

/**
 * Round history of one feed, read forward as new rounds arrive and backward as far as the oldest open
 * order on the market needs. Every open order widens that window the same way, whatever its kind, so
 * the reads say nothing about which orders are trailing stops. The backward walk stays inside the
 * current feed phase. When the phase changes while the agent runs, the rounds of the old phase are
 * kept (after reading its last rounds), because the escrow still accepts them as peaks of orders
 * created before the change. Rounds of an older phase the agent never saw are not read, so after a
 * restart such an order measures from the current phase only, which can make it fire later, never
 * earlier. The rules for which rounds count mirror VeilstopEscrow._peakPrice.
 */
export class FeedHistory {
  readonly feed: Address;
  readonly #reader: FeedReader;
  readonly #batch: number;
  readonly #maxBackfill: number;
  /** Rounds of the current phase, ids #first to #last without gaps. */
  readonly #rounds = new Map<bigint, Round>();
  #first: bigint | undefined;
  #last: bigint | undefined;
  /** True once the walk back reached the first round of the phase or an unknown round. */
  #complete = false;
  /** Rounds of earlier phases seen while the agent ran, in id order. */
  #archive: Round[] = [];

  constructor(feed: Address, reader: FeedReader, options: FeedHistoryOptions = {}) {
    this.feed = feed;
    this.#reader = reader;
    this.#batch = options.batch ?? 200;
    this.#maxBackfill = options.maxBackfillPerSync ?? 2_000;
  }

  /** Rounds held, earlier phases included. */
  get size(): number {
    return this.#rounds.size + this.#archive.length;
  }

  /** Reads new rounds, then walks back until a round older than `oldestNeededAt` is cached. */
  async sync(oldestNeededAt: bigint | undefined): Promise<void> {
    this.#cache = undefined;
    const latest = await this.#reader.latestRound(this.feed);
    if (this.#last !== undefined && latest.roundId < this.#last) {
      // Round ids never go back on a working feed. Trust nothing held so far.
      this.#archive = [];
      this.#restart(latest);
    } else if (this.#last === undefined) {
      this.#restart(latest);
    } else if (phaseOf(latest.roundId) !== phaseOf(this.#last)) {
      await this.#readPhaseTail();
      for (let id = this.#first!; id <= this.#last; id++) this.#archive.push(this.#rounds.get(id)!);
      this.#restart(latest);
    } else if (latest.roundId > this.#last) {
      const ids: bigint[] = [];
      for (let id = this.#last + 1n; id < latest.roundId; id++) ids.push(id);
      const got = await this.#read(ids);
      // A gap would break the next-round rule, so start the phase over if one shows up.
      if (got.some((r) => r === undefined)) {
        this.#last = undefined;
        return this.sync(oldestNeededAt);
      }
      for (const r of got) this.#rounds.set(r!.roundId, r!);
      this.#rounds.set(latest.roundId, latest);
      this.#last = latest.roundId;
    }

    this.#prune(oldestNeededAt);
    let budget = this.#maxBackfill;
    while (oldestNeededAt !== undefined && !this.#complete && budget > 0) {
      const first = this.#rounds.get(this.#first!)!;
      if (first.updatedAt < oldestNeededAt) break;
      const phaseStart = (this.#first! >> 64n) << 64n;
      const lowest = this.#first! - BigInt(Math.min(this.#batch, budget));
      const from = lowest > phaseStart ? lowest : phaseStart + 1n;
      const ids: bigint[] = [];
      for (let id = this.#first! - 1n; id >= from; id--) ids.push(id);
      if (ids.length === 0) {
        this.#complete = true;
        break;
      }
      budget -= ids.length;
      const got = await this.#read(ids);
      for (const r of got) {
        if (r === undefined) {
          this.#complete = true;
          break;
        }
        this.#rounds.set(r.roundId, r);
        this.#first = r.roundId;
      }
      if ((this.#first! & AGGREGATOR_ROUND_MASK) <= 1n) this.#complete = true;
    }
  }

  /**
   * Highest round the escrow accepts as the order's peak, same rule as VeilstopEscrow._peakPrice. On
   * the feed the order was created against, every round from its startRound on counts (ids only grow,
   * across phases too). On another feed (the market moved after creation), only rounds published after
   * the creation second count.
   */
  peak(order: PeakAnchor): PeakState {
    if (this.#first === undefined) return "loading";
    if (this.#isLoading(order)) return "loading";
    const index = this.#index();
    const start = this.#firstCounting(index.rounds, order);
    if (start === index.rounds.length) return null;
    const r = index.rounds[index.best[start]];
    return { roundId: r.roundId, price: r.answer };
  }

  /**
   * Answer of the latest round published at or before `at`, the price an order created at `at` saw.
   * Undefined while the history does not reach back that far, or when no round is that old.
   */
  priceAt(at: bigint): bigint | undefined {
    if (this.#first === undefined) return undefined;
    const rounds = this.#index().rounds;
    if (rounds[0].updatedAt > at) return undefined;
    let lo = 0;
    let hi = rounds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (rounds[mid].updatedAt <= at) lo = mid;
      else hi = mid - 1;
    }
    return rounds[lo].answer;
  }

  /** The plain linear rule, kept for tests that check the indexed peak against it. */
  peakLinear(order: PeakAnchor): PeakState {
    if (this.#first === undefined) return "loading";
    if (this.#isLoading(order)) return "loading";
    const sameFeed = this.#sameFeed(order);
    let best: Peak | null = null;
    for (const r of this.#index().rounds) {
      const counts = sameFeed ? r.roundId >= order.startRound : r.updatedAt > order.createdAt;
      if (counts && (best === null || r.answer > best.price)) best = { roundId: r.roundId, price: r.answer };
    }
    return best;
  }

  #sameFeed(order: PeakAnchor): boolean {
    return order.startFeed.toLowerCase() === this.feed.toLowerCase();
  }

  /** True while rounds that count for the order may still be missing below the cached window. */
  #isLoading(order: PeakAnchor): boolean {
    if (this.#complete) return false;
    const first = this.#first!;
    if (this.#sameFeed(order)) {
      return phaseOf(order.startRound) < phaseOf(first) || (phaseOf(order.startRound) === phaseOf(first) && order.startRound < first);
    }
    return this.#rounds.get(first)!.updatedAt > order.createdAt;
  }

  /** Position of the first round that counts. Rounds publish in order, so the ones that count form a suffix. */
  #firstCounting(rounds: readonly Round[], order: PeakAnchor): number {
    const sameFeed = this.#sameFeed(order);
    let lo = 0;
    let hi = rounds.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const counts = sameFeed ? rounds[mid].roundId >= order.startRound : rounds[mid].updatedAt > order.createdAt;
      if (counts) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** Rounds in id order (earlier phases first) and, for each position, where the highest answer from there on sits. */
  #cache: { rounds: Round[]; best: number[] } | undefined;

  #index(): { rounds: Round[]; best: number[] } {
    if (this.#cache) return this.#cache;
    const rounds: Round[] = [...this.#archive];
    for (let id = this.#first!; id <= this.#last!; id++) rounds.push(this.#rounds.get(id)!);
    const best = new Array<number>(rounds.length);
    for (let i = rounds.length - 1; i >= 0; i--) {
      // Ties go to the earlier round, like a forward scan that keeps the first highest answer.
      best[i] = i === rounds.length - 1 || rounds[i].answer >= rounds[best[i + 1]].answer ? i : best[i + 1];
    }
    this.#cache = { rounds, best };
    return this.#cache;
  }

  /** Starts the current phase over from `latest`. The archive stays. */
  #restart(latest: Round): void {
    this.#rounds.clear();
    this.#rounds.set(latest.roundId, latest);
    this.#first = this.#last = latest.roundId;
    this.#complete = (latest.roundId & AGGREGATOR_ROUND_MASK) <= 1n;
  }

  /**
   * Reads the rounds an ending phase published after the last one cached, up to its first unknown
   * round, at most maxBackfillPerSync of them. Missing ones only lower a later peak.
   */
  async #readPhaseTail(): Promise<void> {
    let budget = this.#maxBackfill;
    while (budget > 0) {
      const count = Math.min(this.#batch, budget);
      const ids: bigint[] = [];
      for (let i = 1; i <= count; i++) ids.push(this.#last! + BigInt(i));
      budget -= count;
      const got = await this.#read(ids);
      for (const r of got) {
        if (r === undefined || r.roundId !== this.#last! + 1n) return;
        this.#rounds.set(r.roundId, r);
        this.#last = r.roundId;
      }
    }
  }

  /**
   * Drops rounds that no open order can use: everything before the newest round published before
   * `oldestNeededAt`. That round itself stays, because it may be an order's start round. Rounds publish
   * in order across phases too, so a current-phase round that old makes the whole archive useless.
   */
  #prune(oldestNeededAt: bigint | undefined): void {
    if (this.#first === undefined || this.#last === undefined || oldestNeededAt === undefined) return;
    for (let id = this.#last; id >= this.#first; id--) {
      if (this.#rounds.get(id)!.updatedAt < oldestNeededAt) {
        this.#archive = [];
        for (let old = this.#first; old < id; old++) this.#rounds.delete(old);
        this.#first = id;
        return;
      }
    }
    for (let i = this.#archive.length - 1; i >= 0; i--) {
      if (this.#archive[i].updatedAt < oldestNeededAt) {
        this.#archive = this.#archive.slice(i);
        return;
      }
    }
  }

  async #read(ids: readonly bigint[]): Promise<(Round | undefined)[]> {
    const out: (Round | undefined)[] = [];
    for (let i = 0; i < ids.length; i += this.#batch) out.push(...(await this.#reader.rounds(this.feed, ids.slice(i, i + this.#batch))));
    return out;
  }
}
