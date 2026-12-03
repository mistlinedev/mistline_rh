// US stock market hours for the feed staleness check of the agent watch. Chainlink stock feeds on
// Robinhood Chain print on a 0.5 percent move and have no heartbeat outside the session, so a quiet
// night, weekend or exchange holiday is normal. The watch therefore measures a feed's silence in
// market time only: the minutes since its last round that fell inside a session on an NYSE trading
// day, in US Eastern time with daylight saving handled by Intl.

/** "regular": 09:30 to 16:00 ET (13:00 on early close days). "extended": 04:00 to 20:00 ET (17:00 on early close days). */
export type MarketHours = "regular" | "extended";

/** NYSE full day closures, from the exchange's published calendar. Extend before the last listed year ends. */
export const NYSE_HOLIDAYS: ReadonlySet<string> = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);

/** NYSE early closes (13:00 ET regular close). */
export const NYSE_EARLY_CLOSES: ReadonlySet<string> = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

/** The last year the two lists above cover. */
export const LAST_CALENDAR_YEAR = 2027;

const OFFSET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "shortOffset" });
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

/** Minutes US Eastern time is ahead of UTC at `ms` (negative, -300 in winter and -240 in summer). */
function easternOffsetMinutes(ms: number): number {
  const name = OFFSET.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  if (!m) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -minutes : minutes;
}

/** The US Eastern calendar date of `ms` as YYYY-MM-DD. */
export function easternDate(ms: number): string {
  return DATE.format(ms);
}

const DAY_MS = 86_400_000;

/** The session of one Eastern calendar date as UTC ms, or undefined on a weekend or holiday. */
export function sessionOn(date: string, hours: MarketHours): { openMs: number; closeMs: number } | undefined {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (weekday === 0 || weekday === 6 || NYSE_HOLIDAYS.has(date)) return undefined;
  // Daylight saving switches at 02:00 on a Sunday, so the offset at noon holds for a weekday's session.
  const offset = easternOffsetMinutes(Date.UTC(y, m - 1, d, 12));
  const at = (minutes: number) => Date.UTC(y, m - 1, d) + (minutes - offset) * 60_000;
  const early = NYSE_EARLY_CLOSES.has(date);
  if (hours === "regular") return { openMs: at(9 * 60 + 30), closeMs: at(early ? 13 * 60 : 16 * 60) };
  return { openMs: at(4 * 60), closeMs: at(early ? 17 * 60 : 20 * 60) };
}

/** Milliseconds between `fromMs` and `toMs` that fall inside a session. Zero when `toMs` is not after `fromMs`. */
export function marketMsBetween(fromMs: number, toMs: number, hours: MarketHours): number {
  if (!(toMs > fromMs)) return 0;
  let total = 0;
  // One step per Eastern calendar date, from the date of fromMs to the date of toMs.
  const last = easternDate(toMs);
  for (let date = easternDate(fromMs), guard = 0; guard < 4_000; guard++) {
    const s = sessionOn(date, hours);
    if (s) {
      const start = Math.max(s.openMs, fromMs);
      const end = Math.min(s.closeMs, toMs);
      if (end > start) total += end - start;
    }
    if (date === last) break;
    const [y, m, d] = date.split("-").map(Number);
    date = new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
  }
  return total;
}
