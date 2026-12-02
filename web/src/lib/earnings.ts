// Earnings awareness for the order ticket and the copilot, in one pure module. The facts come from
// the same-origin Pages Function at /api/earnings/<SYMBOL> (src/earnings/source.mjs), which reads
// Nasdaq. The browser sends only the ticker. Nothing here picks a level for the user.
import type { TicketKind } from "./ticket.ts";

const DAY_MS = 86_400_000;

export interface EarningsReport {
  /** Report date, YYYY-MM-DD. */
  date: string;
  /** The regular session that reacted to it, YYYY-MM-DD. */
  session: string;
  /** That session's open against the close before it, in percent. */
  gapPct: number;
  /** That session's close against the same close, in percent. */
  dayPct: number;
}

export interface NextReport {
  date: string;
  /** "listed" when Nasdaq lists the date, "estimated" when it is last year's date plus 364 days. */
  status: "listed" | "estimated";
  timing: "after-close" | "before-open" | null;
}

export interface EarningsFacts {
  symbol: string;
  asOf: string;
  next: NextReport | null;
  reports: EarningsReport[];
  normalDayPct: number | null;
  source: string;
}

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const isPct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 100;

/** Validates the Function's answer. Anything that does not match gives undefined, never a throw. */
export function parseFacts(raw: unknown): EarningsFacts | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.symbol !== "string" || typeof o.asOf !== "string" || typeof o.source !== "string" || !Array.isArray(o.reports)) return undefined;
  let next: NextReport | null = null;
  if (o.next !== null) {
    const n = o.next as Record<string, unknown> | undefined;
    if (!n || !isDay(n.date) || (n.status !== "listed" && n.status !== "estimated")) return undefined;
    if (n.timing !== null && n.timing !== "after-close" && n.timing !== "before-open") return undefined;
    next = { date: n.date, status: n.status, timing: n.timing };
  }
  const reports: EarningsReport[] = [];
  for (const r of o.reports as unknown[]) {
    const x = r as Record<string, unknown>;
    if (!x || !isDay(x.date) || !isDay(x.session) || !isPct(x.gapPct) || !isPct(x.dayPct)) return undefined;
    reports.push({ date: x.date, session: x.session, gapPct: x.gapPct, dayPct: x.dayPct });
  }
  const normalDayPct = o.normalDayPct === null ? null : isPct(o.normalDayPct) ? o.normalDayPct : undefined;
  if (normalDayPct === undefined) return undefined;
  return { symbol: o.symbol, asOf: o.asOf, next, reports, normalDayPct, source: o.source };
}

export async function fetchEarnings(symbol: string, send: typeof fetch = fetch): Promise<EarningsFacts> {
  const res = await send(`/api/earnings/${encodeURIComponent(symbol)}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Earnings dates did not load (${res.status})`);
  const facts = parseFacts(await res.json());
  if (!facts) throw new Error("Earnings dates came back in an unexpected shape");
  return facts;
}

/** Start of the report day, 00:00 UTC, which is before any US pre-market report. */
export const reportStartMs = (next: NextReport) => Date.parse(`${next.date}T00:00:00Z`);

/** Whether an order placed now with this expiry is still open on the report day. */
export function reportInWindow(next: NextReport | null, expiryDays: number, nowMs: number): boolean {
  if (!next) return false;
  const start = reportStartMs(next);
  return start + DAY_MS > nowMs && start <= nowMs + expiryDays * DAY_MS;
}

/** The longest expiry option that ends before the report day starts, or undefined when none does. */
export function longestExpiryBefore(next: NextReport | null, options: readonly number[], nowMs: number): number | undefined {
  if (!next) return undefined;
  const start = reportStartMs(next);
  const fits = options.filter((d) => nowMs + d * DAY_MS <= start);
  return fits.length ? Math.max(...fits) : undefined;
}

export interface ReportStats {
  count: number;
  meanAbsDayPct: number;
  /** The report whose session closed furthest from the close before it. */
  worst: EarningsReport;
  /** The largest opening gap, either way. */
  widestGap: EarningsReport;
}

export function reportStats(reports: readonly EarningsReport[]): ReportStats | undefined {
  if (reports.length === 0) return undefined;
  const byAbs = (k: "dayPct" | "gapPct") => [...reports].sort((a, b) => Math.abs(b[k]) - Math.abs(a[k]))[0];
  const mean = reports.reduce((a, r) => a + Math.abs(r.dayPct), 0) / reports.length;
  return { count: reports.length, meanAbsDayPct: Math.round(mean * 100) / 100, worst: byAbs("dayPct"), widestGap: byAbs("gapPct") };
}

/** "Jan 27, 2027" in UTC, so the date does not shift with the reader's timezone. */
export const formatDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

const pct = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(2)}%`;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** "Jan 27, 2027 (estimated from last year's date, not announced)" and the like. */
export function nextReportText(symbol: string, next: NextReport): string {
  const when = next.timing === "after-close" ? ", after the close" : next.timing === "before-open" ? ", before the open" : "";
  const status = next.status === "listed" ? "listed by Nasdaq" : "estimated from last year's date, not announced yet";
  return `${symbol} reports earnings on ${formatDay(next.date)}${when} (${status})`;
}

/** What a gap past the trigger means for this order type, in one sentence. */
export function gapSentence(kind: TicketKind): string {
  if (kind === "dip") return "A gap down can fill the buy below your level, at the first fresh price.";
  if (kind === "breakout") return "A gap up can fill the buy above your level, at the first fresh price.";
  if (kind === "tp") return "A gap up can fill the take-profit above your level, at the first fresh price.";
  return "A gap can carry the price past your stop before the next fresh price, and the order then fills at that price, below your stop.";
}

export interface EarningsNote {
  headline: string;
  lines: string[];
}

/**
 * The ticket's note when the order would still be open on the report day, else undefined.
 * `orderUsd` is the order's size in dollars (tokens at the feed price, or the USDG to spend).
 */
export function earningsNote(facts: EarningsFacts | undefined, opts: { kind: TicketKind; expiryDays: number; nowMs: number; orderUsd?: number }): EarningsNote | undefined {
  if (!facts?.next || !reportInWindow(facts.next, opts.expiryDays, opts.nowMs)) return undefined;
  const lines: string[] = [];
  const stats = reportStats(facts.reports);
  if (stats) {
    const worthWorst = opts.orderUsd ? `, about ${usd((Math.abs(stats.worst.dayPct) / 100) * opts.orderUsd)} on this order` : "";
    lines.push(
      `Over the last ${stats.count} reports the next session closed ${stats.meanAbsDayPct.toFixed(2)}% away on average${facts.normalDayPct !== null ? ` (a normal day ${facts.normalDayPct.toFixed(2)}%)` : ""}. The largest was ${pct(stats.worst.dayPct)} after ${formatDay(stats.worst.date)}${worthWorst}, and the widest opening gap ${pct(stats.widestGap.gapPct)}.`,
    );
  }
  lines.push(gapSentence(opts.kind));
  lines.push("Past reports do not predict the next one.");
  return { headline: `${nextReportText(facts.symbol, facts.next)}, while this order is open.`, lines };
}

/** Facts for the copilot's system prompt. Empty when nothing loaded. */
export function earningsLines(facts: EarningsFacts | undefined): string[] {
  if (!facts) return [];
  const out: string[] = [];
  if (facts.next) out.push(`Earnings: ${nextReportText(facts.symbol, facts.next)}.`);
  const stats = reportStats(facts.reports);
  if (stats) {
    out.push(
      `Earnings history (${facts.source}): over the last ${stats.count} reports the next session closed ${stats.meanAbsDayPct.toFixed(2)}% away on average, the largest ${pct(stats.worst.dayPct)} after ${formatDay(stats.worst.date)}, the widest opening gap ${pct(stats.widestGap.gapPct)}${facts.normalDayPct !== null ? `. A normal day moved ${facts.normalDayPct.toFixed(2)}%` : ""}.`,
    );
  }
  if (out.length) {
    out.push(
      "You may mention the report date when a draft's expiry covers it, and say that a gap can fill a stop below its level. Never say whether to hold through earnings, never predict the report, and leave the choice of expiry to the user.",
    );
  }
  return out;
}
