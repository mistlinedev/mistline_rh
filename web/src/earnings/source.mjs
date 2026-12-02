// Earnings facts for the order ticket, served by the Pages Function at /api/earnings/<SYMBOL>.
// Nasdaq's public API answers without a key but without CORS, so the browser cannot call it itself.
// The browser sends only the ticker. The answer is the same for every visitor and is cached.
//
// Sources, all on api.nasdaq.com:
// - analyst/<SYMBOL>/earnings-date: the next report date when Nasdaq's vendor (Zacks) lists one
// - company/<SYMBOL>/earnings-surprise: the last four report dates
// - quote/<SYMBOL>/historical: regular-session daily open and close prices
// When no next date is listed, the estimate is the same quarter's report a year earlier plus 364
// days (the same weekday), marked as estimated.

export const PREFIX = "/api/earnings/";
export const NASDAQ = "https://api.nasdaq.com/api/";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const DAY_MS = 86_400_000;
/** The next date is estimated from a report 364 days earlier, at least this long after the last report. */
const MIN_QUARTER_GAP_DAYS = 60;

/** Market symbols from deployment.json, whose `markets` is an object keyed by symbol. */
export function symbolsOf(deployment) {
  const markets = deployment?.markets;
  const list = Array.isArray(markets) ? markets : markets && typeof markets === "object" ? Object.values(markets) : [];
  return list.map((m) => m?.symbol).filter((s) => typeof s === "string" && /^[A-Z]{1,6}$/.test(s));
}

const round2 = (x) => Math.round(x * 100) / 100;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** "10/21/2026" to "2026-10-21", or undefined. */
export function usDate(text) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(text ?? "").trim());
  if (!m) return undefined;
  const iso = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

const money = (text) => {
  const n = Number(String(text ?? "").replace(/[$,]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Daily sessions sorted oldest first, from the historical endpoint. Rows that do not parse are left out. */
export function parseSessions(json) {
  const rows = json?.data?.tradesTable?.rows;
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    const date = usDate(r?.date);
    const open = money(r?.open);
    const close = money(r?.close);
    if (date && open && close) out.push({ date, open, close });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Report dates, newest first, from the earnings-surprise endpoint. */
export function parseReportDates(json) {
  const rows = json?.data?.earningsSurpriseTable?.rows;
  if (!Array.isArray(rows)) return [];
  return [...new Set(rows.map((r) => usDate(r?.dateReported)).filter(Boolean))].sort().reverse();
}

/** The listed next date and its timing from the earnings-date endpoint, or undefined. */
export function parseListedDate(json) {
  const text = [json?.data?.reportText, json?.data?.announcement].filter((t) => typeof t === "string").join(" ");
  const m = /(\d{1,2}\/\d{1,2}\/\d{4})/.exec(text);
  const date = m ? usDate(m[1]) : undefined;
  if (!date) return undefined;
  const timing = /after (the )?market close|after-hours/i.test(text) ? "after-close" : /before (the )?market open|pre-market/i.test(text) ? "before-open" : undefined;
  return { date, timing };
}

/**
 * How the price reacted to each report. Nasdaq does not say whether a past report came before the
 * open or after the close, so the reaction session is the one with the larger opening gap: the
 * report day itself (a report before the open) or the next day (a report after the close).
 * gapPct is that session's open against the close before it, dayPct its close against the same close.
 */
export function reportMoves(sessions, reportDates) {
  const index = new Map(sessions.map((s, i) => [s.date, i]));
  const moves = [];
  for (const date of reportDates) {
    const i = index.get(date);
    if (i === undefined || i < 1 || i + 1 >= sessions.length) continue;
    const [prev, day, next] = [sessions[i - 1], sessions[i], sessions[i + 1]];
    const sameGap = day.open / prev.close - 1;
    const nextGap = next.open / day.close - 1;
    const move =
      Math.abs(nextGap) >= Math.abs(sameGap)
        ? { date, session: next.date, gapPct: round2(nextGap * 100), dayPct: round2((next.close / day.close - 1) * 100) }
        : { date, session: day.date, gapPct: round2(sameGap * 100), dayPct: round2((day.close / prev.close - 1) * 100) };
    moves.push(move);
  }
  return moves;
}

/** Mean absolute close to close move on the days that were not a report reaction, in percent. */
export function normalDayPct(sessions, moves) {
  const skip = new Set(moves.map((m) => m.session));
  const days = [];
  for (let i = 1; i < sessions.length; i++) {
    if (!skip.has(sessions[i].date)) days.push(Math.abs(sessions[i].close / sessions[i - 1].close - 1) * 100);
  }
  return days.length ? round2(days.reduce((a, b) => a + b, 0) / days.length) : undefined;
}

/** The next report: the listed date if it is today or later, else the same quarter a year earlier plus 364 days. */
export function nextReport(listed, reportDates, nowMs) {
  const today = isoDay(nowMs);
  if (listed && listed.date >= today) return { date: listed.date, status: "listed", timing: listed.timing ?? null };
  const latest = reportDates[0];
  if (!latest) return null;
  const floor = isoDay(Date.parse(latest) + MIN_QUARTER_GAP_DAYS * DAY_MS);
  const candidates = reportDates
    .map((d) => isoDay(Date.parse(d) + 364 * DAY_MS))
    .filter((d) => d >= today && d >= floor)
    .sort();
  return candidates.length ? { date: candidates[0], status: "estimated", timing: null } : null;
}

async function nasdaq(send, path) {
  const res = await send(NASDAQ + path, { headers: { "user-agent": UA, accept: "application/json" } });
  if (!res.ok) throw new Error(`nasdaq ${path.split("?")[0]} answered ${res.status}`);
  return res.json();
}

/** Every fact the ticket shows, for one symbol. Throws when Nasdaq does not answer. */
export async function earningsFacts(symbol, { fetch: send = fetch, now = Date.now() } = {}) {
  const [dateJson, surpriseJson] = await Promise.all([nasdaq(send, `analyst/${symbol}/earnings-date`), nasdaq(send, `company/${symbol}/earnings-surprise`)]);
  const reportDates = parseReportDates(surpriseJson);
  let reports = [];
  let normal;
  if (reportDates.length > 0) {
    const from = isoDay(Date.parse(reportDates[reportDates.length - 1]) - 10 * DAY_MS);
    const historical = await nasdaq(send, `quote/${symbol}/historical?assetclass=stocks&fromdate=${from}&todate=${isoDay(now)}&limit=600`);
    const sessions = parseSessions(historical);
    reports = reportMoves(sessions, reportDates);
    normal = normalDayPct(sessions, reports);
  }
  return {
    symbol,
    asOf: new Date(now).toISOString(),
    next: nextReport(parseListedDate(dateJson), reportDates, now),
    reports,
    normalDayPct: normal ?? null,
    source: "Nasdaq (regular-session prices)",
  };
}

const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-content-type-options": "nosniff", ...extra } });

/** GET /api/earnings/<SYMBOL> for a symbol in `symbols`. */
export async function handle(request, { symbols, fetch: send = fetch, now = Date.now() } = {}) {
  if (request.method !== "GET") return json(405, { error: "GET only" }, { allow: "GET" });
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX)) return json(404, { error: "Not found" });
  const symbol = url.pathname.slice(PREFIX.length);
  if (!/^[A-Z]{1,6}$/.test(symbol) || !symbols?.includes(symbol)) return json(404, { error: "Unknown symbol" });
  try {
    const facts = await earningsFacts(symbol, { fetch: send, now });
    return json(200, facts, { "cache-control": "public, max-age=3600" });
  } catch (error) {
    // A fixed message: the exception text can carry pieces of the upstream body or network details.
    void error;
    return json(502, { error: "Nasdaq did not answer, try again later" }, { "cache-control": "no-store" });
  }
}
