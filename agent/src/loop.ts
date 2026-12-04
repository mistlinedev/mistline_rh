import type { Address } from "viem";
import { KIND_TRAILING_STOP, triggerMet } from "@veilstop/shared";

import { decide, type LegSecret, type MarketView, type TrackedOrder, type WaitReason } from "./decide.ts";
import type { Executor } from "./executor.ts";
import { FeedHistory, type FeedHistoryOptions, type PeakState } from "./feed-history.ts";
import type { EscrowReader, OrderBook, ScanStatus } from "./orderbook.ts";

export interface TriggerLoopOptions {
  book: OrderBook;
  reader: EscrowReader;
  executor: Executor;
  tokens: readonly Address[];
  sessionOpen: () => boolean;
  /** Chain time in seconds. */
  nowSec: () => Promise<bigint>;
  intervalMs?: number;
  log?: (line: string) => void;
  history?: FeedHistoryOptions;
  /** Smallest order value the agent fills, in USDG base units (USDG counted at one dollar). 0 fills any size. */
  minNotional?: bigint;
  /** Wall clock in ms. */
  nowMs?: () => number;
  /** A market view older than this is read again before the next fill attempt. */
  marketMaxAgeMs?: number;
}

/** Why an order waits: the reasons of decide, plus an order worth less than minNotional. */
export type LoopWaitReason = WaitReason | "below-minimum";

/** Public health numbers. Nothing in here says anything about a single order's trigger. */
export interface LoopStatus {
  ticks: number;
  lastTickAt: string | null;
  lastError: string | null;
  openOrders: number;
  ordersWithKeys: number;
  executed: number;
  /** Total failed attempts, never per order. */
  failedAttempts: number;
  /** Set while a used up signature budget or a lost registration pauses every send. */
  sendsPausedUntil: string | null;
  /**
   * Open orders whose market round history does not reach back to their creation yet (audit V6-02).
   * Counted for every open order alike, whatever its legs, so the number says nothing about which
   * orders are trailing stops. A count that stays above zero means a trailing leg could be stuck.
   */
  historyLoading: number;
  /**
   * Catch-up progress of the order id scan (audit F9-01). Until caughtUp is true some older ids have
   * not been read yet, so an old open order may still be unwatched.
   */
  scan: ScanStatus | null;
}

/** USDG value of an order at `feedPrice`: the escrowed USDG of a buy, amount times price for a sell. */
export function notional(order: TrackedOrder, feedPrice: bigint, priceScale: bigint | undefined): bigint | undefined {
  if (order.buy) return order.amount;
  return priceScale ? (order.amount * feedPrice) / priceScale : undefined;
}

interface Candidate {
  order: TrackedOrder;
  leg: LegSecret;
  peakRoundId?: bigint;
  /** The leg was already met by the price at creation, a market order the web ticket refuses. */
  metAtCreation: boolean;
  /** USDG value, -1 when unknown. */
  value: bigint;
}

const sameView = (a: MarketView, b: MarketView) =>
  a.enabled === b.enabled && a.feedOk === b.feedOk && a.fresh === b.fresh && a.oraclePaused === b.oraclePaused && a.withinBand === b.withinBand && a.feedPrice === b.feedPrice;

const short = (error: unknown, max: number) => (error instanceof Error ? error.message.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, max) : "unknown");

/**
 * Polls the escrow and the market gates, and executes orders whose trigger the Chainlink price
 * has crossed. Ticks never overlap, an error ends only the current tick. Within a tick, orders whose
 * leg was not already met at creation go first, larger value first, and orders below minNotional are
 * skipped. The market is read again before each fill attempt once the last read is older than
 * marketMaxAgeMs, and a moved market ranks the queue again, so an order that crosses during a long
 * queue is not judged on a stale price. Store lookups run after the fills.
 */
export class TriggerLoop {
  readonly #o: Required<Omit<TriggerLoopOptions, "history">> & { history?: FeedHistoryOptions };
  readonly #histories = new Map<string, FeedHistory>();
  /** priceScale per market, read once per feed. */
  readonly #scales = new Map<string, { feed: string; scale: bigint }>();
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #stopped = false;
  #inflight: Promise<unknown> | undefined;
  readonly status: LoopStatus = { ticks: 0, lastTickAt: null, lastError: null, openOrders: 0, ordersWithKeys: 0, executed: 0, failedAttempts: 0, sendsPausedUntil: null, historyLoading: 0, scan: null };

  constructor(options: TriggerLoopOptions) {
    this.#o = { intervalMs: 5_000, log: console.log, minNotional: 0n, nowMs: Date.now, marketMaxAgeMs: 1_000, ...options };
  }

  start(): void {
    this.#stopped = false;
    const run = async () => {
      this.#inflight = this.tick();
      await this.#inflight;
      if (!this.#stopped) this.#timer = setTimeout(run, this.#o.intervalMs);
    };
    void run();
  }

  /**
   * Stops scheduling ticks and resolves once a tick in progress has finished, so no fill is in
   * flight when it resolves. Used before the agent deletes its account on shutdown.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#inflight;
  }

  /**
   * Keeps one round history per market with open orders, reaching back to the oldest open order on
   * it. The window depends on every open order, never on which legs are trailing stops. A market
   * without open orders keeps no history. A read error on one market keeps what that market's history
   * already holds (a sync that throws leaves it consistent) and tries again next tick, so its trailing
   * legs at worst miss the newest rounds for a tick, and every other market is not touched. A new
   * history is built only when the market's feed address changes.
   */
  async #syncHistories(): Promise<void> {
    const open = this.#o.book.open();
    for (const token of this.#o.tokens) {
      const key = token.toLowerCase();
      let oldest: bigint | undefined;
      for (const o of open) if (o.token.toLowerCase() === key && (oldest === undefined || o.createdAt < oldest)) oldest = o.createdAt;
      if (oldest === undefined) {
        this.#histories.delete(key);
        continue;
      }
      let feed: Address;
      try {
        feed = await this.#o.reader.marketFeed(token);
        let history = this.#histories.get(key);
        if (!history || history.feed.toLowerCase() !== feed.toLowerCase()) {
          history = new FeedHistory(feed, this.#o.reader, this.#o.history);
          this.#histories.set(key, history);
        }
        await history.sync(oldest);
      } catch (error) {
        this.#o.log(`Feed history for ${key} failed: ${short(error, 160)}`);
        continue;
      }
      try {
        if (this.#scales.get(key)?.feed !== feed.toLowerCase()) this.#scales.set(key, { feed: feed.toLowerCase(), scale: await this.#o.reader.marketPriceScale(token) });
      } catch {
        // The value of this market's orders stays unknown, so they are ranked last among their group
        // and not held to the minimum until a read succeeds.
      }
    }
  }

  /**
   * Decides every order on the latest market views and returns the ones to execute, best first.
   * Every other order gets its wait reason in `reasons`.
   */
  #rank(orders: readonly TrackedOrder[], markets: Map<string, { view: MarketView; at: number }>, now: bigint, sessionOpen: boolean, reasons: Map<bigint, LoopWaitReason>): Candidate[] {
    const out: Candidate[] = [];
    for (const order of orders) {
      const key = order.token.toLowerCase();
      const history = this.#histories.get(key);
      const peak: PeakState = history ? history.peak(order) : "loading";
      const market = markets.get(key)?.view;
      const decision = decide(order, market, now, sessionOpen, peak);
      if (decision.action === "wait") {
        reasons.set(order.id, decision.reason);
        continue;
      }
      const value = notional(order, market!.feedPrice, this.#scales.get(key)?.scale);
      if (value !== undefined && value < this.#o.minNotional) {
        reasons.set(order.id, "below-minimum");
        continue;
      }
      reasons.delete(order.id);
      // A trailing stop cannot be met at creation. Any other leg is checked against the feed round
      // that was the latest when the order was created.
      const createdPrice = decision.leg.params.kind === KIND_TRAILING_STOP ? undefined : history?.priceAt(order.createdAt);
      out.push({
        order,
        leg: decision.leg,
        peakRoundId: decision.peakRoundId,
        metAtCreation: createdPrice !== undefined && triggerMet(decision.leg.params, createdPrice),
        value: value ?? -1n,
      });
    }
    return out.sort(
      (a, b) =>
        Number(a.metAtCreation) - Number(b.metAtCreation) ||
        (a.value === b.value ? 0 : a.value > b.value ? -1 : 1) ||
        (a.order.id === b.order.id ? 0 : a.order.id < b.order.id ? -1 : 1),
    );
  }

  /** Attempts the ranked orders one at a time until the queue is empty or sends are paused. */
  async #fill(orders: readonly TrackedOrder[], markets: Map<string, { view: MarketView; at: number }>, now: bigint, sessionOpen: boolean, reasons: Map<bigint, LoopWaitReason>): Promise<void> {
    const executor = this.#o.executor;
    const tried = new Set<bigint>();
    // Markets read since the last attempt are not read again before it, which bounds the reads and
    // the ranking passes between two attempts by the number of markets.
    const readSinceAttempt = new Set<string>();
    let queue = this.#rank(orders, markets, now, sessionOpen, reasons);
    while (queue.length > 0) {
      if (executor.pausedUntil !== undefined) return;
      const next = queue.shift()!;
      if (tried.has(next.order.id) || !executor.ready(next.order.id)) continue;
      const key = next.order.token.toLowerCase();
      const seen = markets.get(key);
      if (seen && !readSinceAttempt.has(key) && this.#o.nowMs() - seen.at >= this.#o.marketMaxAgeMs) {
        let view: MarketView;
        try {
          view = await this.#o.reader.marketStatus(next.order.token);
        } catch (error) {
          // Only this market waits: without a view its orders rank as "no-market" this tick.
          this.#o.log(`Market status for ${key} failed: ${short(error, 160)}`);
          markets.delete(key);
          queue = this.#rank(orders.filter((o) => !tried.has(o.id)), markets, now, sessionOpen, reasons);
          continue;
        }
        markets.set(key, { view, at: this.#o.nowMs() });
        readSinceAttempt.add(key);
        if (!sameView(view, seen.view)) {
          // The market moved while earlier fills were sent. Rank again, so an order that crossed meanwhile goes first.
          queue = this.#rank(orders.filter((o) => !tried.has(o.id)), markets, now, sessionOpen, reasons);
          continue;
        }
      }
      tried.add(next.order.id);
      readSinceAttempt.clear();
      const result = await executor.execute(next.order, next.leg, next.peakRoundId);
      if (result.status === "executed") {
        this.#o.book.forget(next.order.id);
        this.#o.log(`Executed order ${next.order.id} in ${result.hash}`);
      } else if (result.status === "failed") {
        // No order id: in the public CVM log the line would say which order has crossed.
        this.#o.log(`Order not executed (${result.why})`);
      } else if (result.status === "paused") {
        this.#o.log(`Sends paused until ${new Date(result.until).toISOString()} (${result.why})`);
        return;
      }
    }
  }

  /**
   * How many open orders on a market of this agent wait for their market's round history, the same
   * answer FeedHistory.peak gives a trailing leg. Asked for every order, never by leg kind. The book
   * has already dropped expired orders.
   */
  #historyLoading(open: readonly TrackedOrder[]): number {
    const markets = new Set(this.#o.tokens.map((t) => t.toLowerCase()));
    let count = 0;
    for (const order of open) {
      const key = order.token.toLowerCase();
      if (!markets.has(key)) continue;
      const history = this.#histories.get(key);
      if (!history || history.peak(order) === "loading") count++;
    }
    return count;
  }

  /** One pass. Returns the wait reasons seen, one per order, for tests. */
  async tick(): Promise<Map<LoopWaitReason, number>> {
    const reasons = new Map<bigint, LoopWaitReason>();
    const waits = new Map<LoopWaitReason, number>();
    if (this.#running) return waits;
    this.#running = true;
    try {
      const now = await this.#o.nowSec();
      await this.#o.book.refresh(now);
      await this.#syncHistories();
      const sessionOpen = this.#o.sessionOpen();
      const markets = new Map<string, { view: MarketView; at: number }>();
      for (const token of this.#o.tokens) {
        // A failed read leaves this market out for the tick ("no-market" for its orders), not every market.
        try {
          markets.set(token.toLowerCase(), { view: await this.#o.reader.marketStatus(token), at: this.#o.nowMs() });
        } catch (error) {
          this.#o.log(`Market status for ${token.toLowerCase()} failed: ${short(error, 160)}`);
        }
      }

      await this.#fill(this.#o.book.open(), markets, now, sessionOpen, reasons);
      // Store lookups run after the fills, so an order whose legs are known never waits for the
      // store. Orders that just got their legs are tried in the same tick.
      const keyed = await this.#o.book.loadLegs();
      if (keyed.length > 0) await this.#fill(keyed, markets, now, sessionOpen, reasons);

      const open = this.#o.book.open();
      const paused = this.#o.executor.pausedUntil;
      Object.assign(this.status, {
        openOrders: open.length,
        ordersWithKeys: open.filter((o) => o.legs.length > 0).length,
        executed: this.#o.executor.stats.executed,
        failedAttempts: this.#o.executor.stats.failed,
        sendsPausedUntil: paused === undefined ? null : new Date(paused).toISOString(),
        historyLoading: this.#historyLoading(open),
        lastError: null,
      });
    } catch (error) {
      this.status.lastError = short(error, 200);
      this.#o.log(`Tick failed: ${this.status.lastError}`);
    } finally {
      this.status.scan = this.#o.book.scan();
      this.status.ticks++;
      this.status.lastTickAt = new Date(this.#o.nowMs()).toISOString();
      this.#running = false;
    }
    for (const reason of reasons.values()) waits.set(reason, (waits.get(reason) ?? 0) + 1);
    return waits;
  }
}
