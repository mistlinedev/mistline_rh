import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// @ts-expect-error plain JS module shared with the Pages Function
import { handle, nextReport, symbolsOf, parseListedDate, parseSessions, reportMoves, usDate } from "../src/earnings/source.mjs";
import { earningsLines, earningsNote, longestExpiryBefore, parseFacts, reportInWindow, type EarningsFacts } from "../src/lib/earnings.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const NOW = Date.parse("2026-11-29T16:00:00Z");
const DAY = 86_400_000;

function nasdaq(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const send = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push(url);
    assert.match(init.headers["user-agent"], /Mozilla/);
    const path = new URL(url).pathname;
    const key = Object.keys(overrides).find((k) => path.includes(k));
    if (key) return overrides[key] instanceof Response ? (overrides[key] as Response) : Response.json(overrides[key]);
    if (path.endsWith("/earnings-date")) return Response.json(fixture("nasdaq-tsla-date.json"));
    if (path.endsWith("/earnings-surprise")) return Response.json(fixture("nasdaq-tsla-surprise.json"));
    if (path.endsWith("/historical")) return Response.json(fixture("nasdaq-tsla-historical.json"));
    return new Response("no", { status: 404 });
  };
  return { calls, send };
}

test("the Function's symbol list comes from the real deployment.json", () => {
  const deployment = JSON.parse(readFileSync(new URL("../src/generated/deployment.json", import.meta.url), "utf8"));
  assert.deepEqual(symbolsOf(deployment), Object.values(deployment.markets as Record<string, { symbol: string }>).map((m) => m.symbol));
  assert.ok(symbolsOf(deployment).includes("TSLA"));
  assert.deepEqual(symbolsOf({ markets: [{ symbol: "NVDA" }, { symbol: "bad sym" }] }), ["NVDA"]);
  assert.deepEqual(symbolsOf(undefined), []);
});

const get = (path: string) => new Request(`https://mistline.pages.dev${path}`);

test("serves TSLA's last four reports from the Nasdaq fixtures and estimates the next date from last year", async () => {
  const { calls, send } = nasdaq();
  const res = await handle(get("/api/earnings/TSLA"), { symbols: ["TSLA"], fetch: send, now: NOW });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") ?? "", /public/);
  const body = await res.json();
  assert.deepEqual(body.next, { date: "2027-01-27", status: "estimated", timing: null });
  assert.deepEqual(
    body.reports.map((r: { date: string; session: string; gapPct: number; dayPct: number }) => [r.date, r.session, r.gapPct, r.dayPct]),
    [
      ["2026-10-21", "2026-10-22", -3.15, -3.08],
      ["2026-07-22", "2026-07-23", -8.83, -14.52],
      ["2026-04-22", "2026-04-23", -3.16, -3.56],
      ["2026-01-28", "2026-01-29", 1.47, -3.45],
    ],
  );
  assert.ok(body.normalDayPct > 1 && body.normalDayPct < 4);
  assert.ok(parseFacts(body), "the browser accepts the Function's own answer");
  assert.equal(calls.length, 3);
  assert.ok(calls.every((u) => u.startsWith("https://api.nasdaq.com/api/")));
});

test("refuses other methods, unknown or lowercase symbols, and reports a Nasdaq failure as 502", async () => {
  const { send, calls } = nasdaq();
  assert.equal((await handle(new Request("https://x.dev/api/earnings/TSLA", { method: "POST" }), { symbols: ["TSLA"], fetch: send })).status, 405);
  for (const p of ["/api/earnings/tsla", "/api/earnings/NVDA", "/api/earnings/TSLA/x", "/api/earnings/"]) {
    assert.equal((await handle(get(p), { symbols: ["TSLA"], fetch: send })).status, 404, p);
  }
  assert.equal(calls.length, 0, "no upstream call for a refused request");
  const down = nasdaq({ "earnings-surprise": new Response("busy", { status: 503 }) });
  const res = await handle(get("/api/earnings/TSLA"), { symbols: ["TSLA"], fetch: down.send, now: NOW });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { error: "Nasdaq did not answer, try again later" }, "no upstream or network detail in the body");
});

test("a date listed by Nasdaq wins over the estimate, with its timing, and a past listed date is ignored", () => {
  const listed = parseListedDate({ data: { reportText: "Tesla, Inc. is estimated to report earnings on 01/27/2027 after market close." } });
  assert.deepEqual(listed, { date: "2027-01-27", timing: "after-close" });
  assert.deepEqual(nextReport(listed, ["2026-10-21", "2026-01-28"], NOW), { date: "2027-01-27", status: "listed", timing: "after-close" });
  assert.equal(parseListedDate(fixture("nasdaq-tsla-date.json")), undefined, "no date in the vendor's 'not provided' text");
  const stale = { date: "2026-10-21", timing: undefined };
  assert.equal(nextReport(stale, ["2026-10-21", "2026-01-28"], NOW)?.status, "estimated");
  assert.equal(nextReport(undefined, [], NOW), null);
});

test("a report before the open reacts the same day when that gap is the larger one", () => {
  const sessions = parseSessions({
    data: {
      tradesTable: {
        rows: [
          { date: "01/02/2026", open: "$100", close: "$100" },
          { date: "01/05/2026", open: "$90", close: "$92" },
          { date: "01/06/2026", open: "$92.5", close: "$93" },
        ],
      },
    },
  });
  assert.deepEqual(reportMoves(sessions, ["2026-01-05"]), [{ date: "2026-01-05", session: "2026-01-05", gapPct: -10, dayPct: -8 }]);
  assert.deepEqual(reportMoves(sessions, ["2026-01-06", "2025-12-01"]), [], "needs a session on both sides");
  assert.equal(usDate("13/40/2026"), undefined);
});

const facts: EarningsFacts = {
  symbol: "TSLA",
  asOf: "2026-11-29T16:00:00.000Z",
  next: { date: "2027-01-27", status: "estimated", timing: null },
  reports: [
    { date: "2026-10-21", session: "2026-10-22", gapPct: -3.15, dayPct: -3.08 },
    { date: "2026-07-22", session: "2026-07-23", gapPct: -8.83, dayPct: -14.52 },
  ],
  normalDayPct: 2.19,
  source: "Nasdaq (regular-session prices)",
};

test("the report falls inside a 90-day order but not a 30-day one, and 30 days is the longest that ends before it", () => {
  assert.equal(reportInWindow(facts.next, 90, NOW), true);
  assert.equal(reportInWindow(facts.next, 30, NOW), false);
  assert.equal(longestExpiryBefore(facts.next, [1, 7, 30, 90], NOW), 30);
  assert.equal(longestExpiryBefore(facts.next, [1, 7, 30, 90], Date.parse("2027-01-26T12:00:00Z")), undefined);
  assert.equal(reportInWindow(facts.next, 1, Date.parse("2027-01-27T20:00:00Z")), true, "still on the report day");
  assert.equal(reportInWindow(facts.next, 90, Date.parse("2027-01-28T00:00:01Z")), false, "after the report day");
});

test("the note names the date, the worst move in dollars and what a gap does to this order type", () => {
  assert.equal(earningsNote(facts, { kind: "stop", expiryDays: 7, nowMs: NOW }), undefined);
  const note = earningsNote(facts, { kind: "stop", expiryDays: 90, nowMs: NOW, orderUsd: 5000 });
  assert.ok(note);
  assert.match(note.headline, /TSLA reports earnings on Jan 27, 2027 \(estimated from last year's date, not announced yet\)/);
  assert.match(note.lines[0], /-14\.52% after Jul 22, 2026, about \$726 on this order/);
  assert.match(note.lines[0], /a normal day 2\.19%/);
  assert.match(note.lines[1], /below your stop/);
  assert.match(earningsNote(facts, { kind: "dip", expiryDays: 90, nowMs: NOW })!.lines[1], /gap down can fill the buy below your level/);
  assert.match(note.lines[2], /do not predict/);
});

test("the copilot gets the date, the history and the no-advice rule, and nothing when facts did not load", () => {
  const lines = earningsLines(facts).join("\n");
  assert.match(lines, /Jan 27, 2027/);
  assert.match(lines, /-14\.52%/);
  assert.match(lines, /Never say whether to hold through earnings/);
  assert.deepEqual(earningsLines(undefined), []);
});

test("parseFacts refuses a wrong shape instead of throwing", () => {
  assert.equal(parseFacts(null), undefined);
  assert.equal(parseFacts({ ...facts, next: { date: "soon", status: "estimated", timing: null } }), undefined);
  assert.equal(parseFacts({ ...facts, reports: [{ date: "2026-10-21", session: "2026-10-22", gapPct: "x", dayPct: 1 }] }), undefined);
  assert.equal(parseFacts({ ...facts, normalDayPct: "2" }), undefined);
  assert.deepEqual(parseFacts({ ...facts, next: null })?.next, null);
});
