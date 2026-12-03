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
  /** Rounds read backward per sync, so a long backfill spreads over several ticks. Also the most new
   * rounds read forward in one sync: a larger gap starts the current phase over. */
  maxBackfillPerSync?: number;
}

/** Rounds of one phase in id order, and for each position where the highest answer from there on sits. */
interface Segment {
  phase: bigint;
  rounds: Round[];
  best: number[];
}

/**
 * Round history of one feed, read forward as new rounds arrive and backward as far as the oldest open
 * order on the market needs. Every open order widens that window the same way, whatever its kind, so
 * the reads say nothing about which orders are trailing stops. The backward walk stays inside the
 * current feed phase. When the phase changes while the agent runs, the rounds of the old phase are
 * kept (after reading its last rounds), because they are the peaks of orders created in that phase.
 * Rounds of an older phase the agent never saw are not read, so after a restart such an order
 * measures only from rounds of the current phase published after its creation, which can make it
 * fire later, never earlier.
 *
 * Which rounds count mirrors VeilstopEscrow._peakPrice. Round ids follow publication order only inside
 * one phase (one aggregator): a new aggregator can hold rounds from before it was confirmed, and a
 * rollback gives an old aggregator a new phase. So on the order's start feed a round of the start
 * round's phase counts from startRound on, a round of an earlier phase never, and a round of a later
 * phase (or of another feed) only when published after the creation second.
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

  /**
   * Reads new rounds, then walks back until a round older than `oldestNeededAt` is cached. A read
   * that throws leaves what was read so far, which is consistent and at worst short of the newest
   * rounds, so the caller can keep this history and try again.
   */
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
    } else if (latest.roundId - this.#last > BigInt(this.#maxBackfill)) {
      // Too many new rounds for one read: start the phase over and let the walk back refill it.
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
      this.#cache = undefined;
      if ((this.#first! & AGGREGATOR_ROUND_MASK) <= 1n) this.#complete = true;
    }
  }

  /** Highest round the escrow accepts as the order's peak, same rule as VeilstopEscrow._peakPrice. */
  peak(order: PeakAnchor): PeakState {
    if (this.#first === undefined) return "loading";
    if (this.#isLoading(order)) return "loading";
    let best: Round | undefined;
    for (const segment of this.#index()) {
      const start = this.#firstCounting(segment, order);
      if (start === segment.rounds.length) continue;
      const r = segment.rounds[segment.best[start]];
      // Segments come in id order, so a strict comparison keeps the earlier round on a tie.
      if (best === undefined || r.answer > best.answer) best = r;
    }
    return best === undefined ? null : { roundId: best.roundId, price: best.answer };
  }

  /**
   * Answer of the latest round published at or before `at`, the price an order created at `at` saw.
   * Undefined while the history does not reach back that far, or when no round is that old.
   */
  priceAt(at: bigint): bigint | undefined {
    if (this.#first === undefined) return undefined;
    let found: Round | undefined;
    for (const { rounds } of this.#index()) {
      if (rounds[0].updatedAt > at) continue;
      let lo = 0;
      let hi = rounds.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (rounds[mid].updatedAt <= at) lo = mid;
        else hi = mid - 1;
      }
      // On a tie in time the later phase wins, it is what the proxy answered from then on.
      if (found === undefined || rounds[lo].updatedAt >= found.updatedAt) found = rounds[lo];
    }
    return found?.answer;
  }

  /** The plain linear rule, kept for tests that check the indexed peak against it. */
  peakLinear(order: PeakAnchor): PeakState {
    if (this.#first === undefined) return "loading";
    if (this.#isLoading(order)) return "loading";
    let best: Peak | null = null;
    for (const segment of this.#index()) {
      for (const r of segment.rounds) {
        if (this.#counts(r, order) && (best === null || r.answer > best.price)) best = { roundId: r.roundId, price: r.answer };
      }
    }
    return best;
  }

  #sameFeed(order: PeakAnchor): boolean {
    return order.startFeed.toLowerCase() === this.feed.toLowerCase();
  }

  /** The escrow's rule for one round. */
  #counts(r: Round, order: PeakAnchor): boolean {
    if (this.#sameFeed(order)) {
      if (phaseOf(r.roundId) === phaseOf(order.startRound)) return r.roundId >= order.startRound;
      if (r.roundId < order.startRound) return false;
    }
    return r.updatedAt > order.createdAt;
  }

  /** True while rounds that count for the order may still be missing below the cached window. */
  #isLoading(order: PeakAnchor): boolean {
    if (this.#complete) return false;
    const first = this.#first!;
    if (this.#sameFeed(order) && phaseOf(order.startRound) === phaseOf(first)) return order.startRound < first;
    if (this.#sameFeed(order) && phaseOf(order.startRound) > phaseOf(first)) return false;
    // An order of an earlier phase, or of another feed: current-phase rounds count when published after
    // its creation, so the window is wide enough once its first round is not newer than the order.
    return this.#rounds.get(first)!.updatedAt > order.createdAt;
  }

  /** Position of the first round of a segment that counts. Inside one phase the ones that count form a suffix. */
  #firstCounting(segment: Segment, order: PeakAnchor): number {
    const { rounds } = segment;
    let lo = 0;
    let hi = rounds.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#counts(rounds[mid], order)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  #cache: Segment[] | undefined;

  /** The rounds held, one segment per phase in id order, each with its suffix maxima. */
  #index(): Segment[] {
    if (this.#cache) return this.#cache;
    const all: Round[] = [...this.#archive];
    for (let id = this.#first!; id <= this.#last!; id++) all.push(this.#rounds.get(id)!);
    const segments: Segment[] = [];
    for (const r of all) {
      const phase = phaseOf(r.roundId);
      const last = segments[segments.length - 1];
      if (last && last.phase === phase) last.rounds.push(r);
      else segments.push({ phase, rounds: [r], best: [] });
    }
    for (const s of segments) {
      const { rounds } = s;
      s.best = new Array<number>(rounds.length);
      for (let i = rounds.length - 1; i >= 0; i--) {
        // Ties go to the earlier round, like a forward scan that keeps the first highest answer.
        s.best[i] = i === rounds.length - 1 || rounds[i].answer >= rounds[s.best[i + 1]].answer ? i : s.best[i + 1];
      }
    }
    this.#cache = segments;
    return segments;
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
   * Drops rounds that no open order can use. In each phase that is everything before the newest round
   * published before `oldestNeededAt`, which stays because it may be an order's start round. Phases
   * can overlap in time, so this runs per phase and an old current-phase round says nothing about
   * the archive.
   */
  #prune(oldestNeededAt: bigint | undefined): void {
    if (this.#first === undefined || this.#last === undefined || oldestNeededAt === undefined) return;
    for (let id = this.#last; id >= this.#first; id--) {
      if (this.#rounds.get(id)!.updatedAt < oldestNeededAt) {
        for (let old = this.#first; old < id; old++) this.#rounds.delete(old);
        this.#first = id;
        break;
      }
    }
    const kept: Round[] = [];
    for (let end = this.#archive.length; end > 0; ) {
      const phase = phaseOf(this.#archive[end - 1].roundId);
      let start = end - 1;
      while (start > 0 && phaseOf(this.#archive[start - 1].roundId) === phase) start--;
      let from = start;
      for (let i = end - 1; i >= start; i--) {
        if (this.#archive[i].updatedAt < oldestNeededAt) {
          from = i;
          break;
        }
      }
      kept.unshift(...this.#archive.slice(from, end));
      end = start;
    }
    this.#archive = kept;
  }

  async #read(ids: readonly bigint[]): Promise<(Round | undefined)[]> {
    const out: (Round | undefined)[] = [];
    for (let i = 0; i < ids.length; i += this.#batch) out.push(...(await this.#reader.rounds(this.feed, ids.slice(i, i + this.#batch))));
    return out;
  }
}
