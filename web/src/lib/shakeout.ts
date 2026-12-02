// The shakeout check: how often a stop or trail distance was hit by a swing that came back.
// It replays the distance from every hour of recent price history and counts three outcomes:
// never hit, hit and back above the level within a day (a shakeout), hit and still below.
// Pure and dependency-free so the ticket, the copilot prompt and the tests share one brain.
// Only the ticker leaves the browser (to fetch public candles). The distance never does.

import { percentText } from "./units.ts";

export interface Candle {
  /** Bar open time in ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type ShakeoutKind = "stop" | "trail";

export interface ShakeoutOptions {
  kind: ShakeoutKind;
  /** Distance below the entry (stop) or below the running peak (trail), in percent. */
  distancePct: number;
  /** How long each replayed order stays open, in hours. */
  lifeHours: number;
  /** How long after a fill the price may come back for the fill to count as a shakeout. */
  recoverHours?: number;
}

export interface ShakeoutResult {
  distancePct: number;
  /** Replayed orders, one per start hour. */
  placements: number;
  hits: number;
  /** Hit, then an hourly close back at or above the level within recoverHours. */
  shakeouts: number;
  /** Hit and not back above the level within recoverHours. */
  stayedDown: number;
  /** Median of (close recoverHours after the fill / fill price - 1) over shakeouts. */
  medianRebound?: number;
  /** Median fill shortfall below the level caused by gaps, over all hits, as a fraction. */
  medianGap?: number;
}

const median = (xs: number[]) => {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Replays one distance over the candles. A start at bar i places the order at that bar's close.
 * A stop's level is fixed at close_i x (1 - d). A trail's level follows the highest price seen
 * since the start, using highs up to the previous bar, because the order of high and low inside
 * one bar is unknown. A bar whose low reaches the level fills at the level, or at the bar's open
 * when it opened below it (a gap). Starts whose full life plus the recovery window would run past
 * the data are skipped, so every placement has a known outcome.
 */
export function replay(candles: readonly Candle[], opts: ShakeoutOptions): ShakeoutResult {
  const recover = opts.recoverHours ?? 24;
  const d = opts.distancePct / 100;
  const result: ShakeoutResult = { distancePct: opts.distancePct, placements: 0, hits: 0, shakeouts: 0, stayedDown: 0 };
  if (!(d > 0 && d < 1) || !(opts.lifeHours > 0)) return result;
  const rebounds: number[] = [];
  const gaps: number[] = [];
  const last = candles.length - 1 - opts.lifeHours - recover;
  for (let i = 0; i <= last; i++) {
    result.placements++;
    let peak = candles[i].c;
    for (let j = i + 1; j <= i + opts.lifeHours; j++) {
      const bar = candles[j];
      const level = (opts.kind === "trail" ? peak : candles[i].c) * (1 - d);
      if (bar.l <= level) {
        const fill = Math.min(level, bar.o);
        result.hits++;
        gaps.push(1 - fill / level);
        let back = false;
        for (let k = j + 1; k <= j + recover; k++) {
          if (candles[k].c >= level) {
            back = true;
            break;
          }
        }
        if (back) {
          result.shakeouts++;
          rebounds.push(candles[j + recover].c / fill - 1);
        } else {
          result.stayedDown++;
        }
        break;
      }
      if (opts.kind === "trail" && bar.h > peak) peak = bar.h;
    }
  }
  result.medianRebound = median(rebounds);
  result.medianGap = median(gaps);
  return result;
}

/** Hours an order of `expiryDays` stays open in the replay: its expiry, capped at 30 days so a 90-day window keeps about 60 days of starts. */
export const lifeHoursFor = (expiryDays: number) => Math.min(Math.max(expiryDays, 1), 30) * 24;

/** The distance an order ticket holds, in percent, or undefined when it has none yet. */
export function ticketDistance(kind: "stop" | "tp" | "trail" | "bracket" | "dip" | "breakout", stop: string, trail: string, price?: number): { kind: ShakeoutKind; pct: number } | undefined {
  if (kind === "trail") {
    const t = Number(percentText(trail));
    return Number.isFinite(t) && t > 0 && t < 100 ? { kind: "trail", pct: t } : undefined;
  }
  if (kind === "stop" || kind === "bracket") {
    const s = Number(stop);
    if (!price || !Number.isFinite(s) || s <= 0 || s >= price) return undefined;
    return { kind: "stop", pct: Math.round((1 - s / price) * 10_000) / 100 };
  }
  return undefined;
}

/** Comparison distances shown next to the user's own. */
export const COMPARE_PCTS = [3, 5, 8, 12] as const;

export const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
export const share = (n: number, of: number) => (of > 0 ? n / of : 0);

/** One plain line per distance, for the copilot's facts. */
export function summaryLines(symbol: string, kind: ShakeoutKind, results: readonly ShakeoutResult[], lifeHours: number): string[] {
  const life = lifeHours % 24 === 0 ? `${lifeHours / 24} day` : `${lifeHours} hour`;
  return [
    `Shakeout history for ${symbol} ${kind === "trail" ? "trailing stops" : "stop-losses"}, replayed from every hour of the last 90 days of hourly prices, each order open ${life}s:`,
    ...results.map(
      (r) =>
        `${r.distancePct}%: hit in ${pct(share(r.hits, r.placements))} of placements, back above the level within 24 hours in ${pct(share(r.shakeouts, r.placements))}, still below in ${pct(share(r.stayedDown, r.placements))}.`,
    ),
  ];
}

export const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";

/**
 * Hourly candles of the ticker's 24/7 perp on Hyperliquid (the xyz stock dex), oldest first.
 * The request names only the ticker and the time range.
 */
export async function fetchCandles(symbol: string, days = 90, now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<Candle[]> {
  const res = await fetchImpl(HYPERLIQUID_INFO, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: `xyz:${symbol}`, interval: "1h", startTime: now - days * 86_400_000, endTime: now } }),
  });
  if (!res.ok) throw new Error(`Price history answered ${res.status}`);
  return parseCandles(await res.json());
}

/** Validates the Hyperliquid candle shape and drops malformed bars. */
export function parseCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) throw new Error("Price history came back in an unknown shape");
  const out: Candle[] = [];
  for (const b of raw) {
    if (typeof b !== "object" || b === null) continue;
    const r = b as Record<string, unknown>;
    const c = { t: Number(r.t), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c) };
    if ([c.t, c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) && c.l <= c.h) out.push(c);
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}
