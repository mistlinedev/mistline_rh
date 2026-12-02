import { test } from "node:test";
import assert from "node:assert/strict";

import { systemPrompt } from "../src/lib/copilot.ts";
import { fetchCandles, lifeHoursFor, parseCandles, replay, summaryLines, ticketDistance, type Candle } from "../src/lib/shakeout.ts";

/** Hourly bars from a list of [open, high, low, close]. */
const bars = (rows: [number, number, number, number][]): Candle[] => rows.map(([o, h, l, c], i) => ({ t: i * 3_600_000, o, h, l, c }));
const flat = (n: number, p = 100): [number, number, number, number][] => Array.from({ length: n }, () => [p, p, p, p]);

test("a dip through the stop that closes back above within a day counts as a shakeout", () => {
  const c = bars([...flat(3), [100, 100, 94, 99], ...flat(30)]);
  const r = replay(c, { kind: "stop", distancePct: 5, lifeHours: 5, recoverHours: 3 });
  // Starts 0..2 see the dip at bar 3, later starts never do.
  assert.equal(r.hits, 3);
  assert.equal(r.shakeouts, 3);
  assert.equal(r.stayedDown, 0);
  assert.equal(r.placements, 34 - 1 - 5 - 3 + 1);
  assert.equal(r.medianGap, 0);
  // Filled at the level 95, the close three hours later is 100.
  assert.ok(Math.abs((r.medianRebound ?? 0) - (100 / 95 - 1)) < 1e-12);
});

test("a drop that stays below the level is not a shakeout", () => {
  const c = bars([...flat(3), [100, 100, 90, 90], ...flat(30, 90)]);
  const r = replay(c, { kind: "stop", distancePct: 5, lifeHours: 5, recoverHours: 3 });
  assert.equal(r.hits, 3);
  assert.equal(r.shakeouts, 0);
  assert.equal(r.stayedDown, 3);
  assert.equal(r.medianRebound, undefined);
});

test("a trail follows the peak, while a stop at the same distance stays at the entry", () => {
  const up: [number, number, number, number][] = [100, 105, 110, 115, 120].map((p) => [p, p, p, p]);
  const c = bars([[100, 100, 100, 100], ...up, [120, 120, 113, 113], ...flat(10, 113)]);
  const trail = replay(c, { kind: "trail", distancePct: 5, lifeHours: 8, recoverHours: 2 });
  const stop = replay(c, { kind: "stop", distancePct: 5, lifeHours: 8, recoverHours: 2 });
  // 113 is 5.8% below the 120 peak. Only the stop started at 120 itself reaches it, while the trail
  // fires from every start that rode the climb (100 to 120).
  assert.equal(stop.hits, 1);
  assert.equal(trail.hits, 6);
});

test("a trail uses highs up to the previous bar, so a bar's own high cannot fire its own low", () => {
  // One bar with high 130 and low 120: the trail's peak is still 100 inside that bar, 5% below is 95.
  const c = bars([[100, 100, 100, 100], [100, 130, 120, 125], ...flat(10, 125)]);
  const r = replay(c, { kind: "trail", distancePct: 5, lifeHours: 2, recoverHours: 2 });
  assert.equal(r.hits, 0);
});

test("a bar that opens below the level fills at its open and records the gap", () => {
  const c = bars([...flat(2), [90, 92, 88, 91], ...flat(10, 91)]);
  const r = replay(c, { kind: "stop", distancePct: 5, lifeHours: 3, recoverHours: 2 });
  assert.equal(r.hits, 2);
  assert.ok(Math.abs((r.medianGap ?? 0) - (1 - 90 / 95)) < 1e-12);
});

test("bad distances and short histories give an empty result instead of throwing", () => {
  const c = bars(flat(10));
  assert.equal(replay(c, { kind: "stop", distancePct: 0, lifeHours: 3 }).placements, 0);
  assert.equal(replay(c, { kind: "stop", distancePct: 100, lifeHours: 3 }).placements, 0);
  assert.equal(replay(c, { kind: "stop", distancePct: 5, lifeHours: 48 }).placements, 0);
});

test("the ticket's distance comes from the stop price or the trail", () => {
  assert.deepEqual(ticketDistance("stop", "380", "", 400), { kind: "stop", pct: 5 });
  assert.deepEqual(ticketDistance("bracket", "388", "", 400), { kind: "stop", pct: 3 });
  assert.deepEqual(ticketDistance("trail", "", "6.5", 400), { kind: "trail", pct: 6.5 });
  assert.equal(ticketDistance("stop", "410", "", 400), undefined);
  assert.equal(ticketDistance("stop", "380", "", undefined), undefined);
  assert.equal(ticketDistance("tp", "380", "", 400), undefined);
  assert.equal(ticketDistance("trail", "", "abc", 400), undefined);
});

test("an order's replay life follows its expiry, capped at 30 days", () => {
  assert.equal(lifeHoursFor(1), 24);
  assert.equal(lifeHoursFor(7), 168);
  assert.equal(lifeHoursFor(90), 720);
});

test("candles are validated and sorted", () => {
  const c = parseCandles([
    { t: 2, o: "1", h: "2", l: "0.5", c: "1.5" },
    { t: 1, o: "1", h: "1", l: "1", c: "1" },
    { t: 3, o: "x", h: "1", l: "1", c: "1" },
    { t: 4, o: "1", h: "1", l: "2", c: "1" },
    null,
  ]);
  assert.deepEqual(c.map((b) => b.t), [1, 2]);
  assert.throws(() => parseCandles({ error: "nope" }));
});

test("the price history request names only the ticker and the time range", async () => {
  let sent: { url?: string; body?: unknown } = {};
  const fake = (async (url: string, init: RequestInit) => {
    sent = { url, body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify([{ t: 1, o: "1", h: "1", l: "1", c: "1" }]), { status: 200 });
  }) as unknown as typeof fetch;
  const out = await fetchCandles("TSLA", 90, 90 * 86_400_000 + 5, fake);
  assert.equal(out.length, 1);
  assert.equal(sent.url, "https://api.hyperliquid.xyz/info");
  assert.deepEqual(sent.body, { type: "candleSnapshot", req: { coin: "xyz:TSLA", interval: "1h", startTime: 5, endTime: 90 * 86_400_000 + 5 } });
});

test("the copilot gets the shakeout lines and the no-advice rule only when history loaded", () => {
  const c = bars([...flat(3), [100, 100, 94, 99], ...flat(30)]);
  const lines = summaryLines("TSLA", "stop", [replay(c, { kind: "stop", distancePct: 5, lifeHours: 5, recoverHours: 3 })], 168);
  assert.match(lines[0], /TSLA stop-losses/);
  assert.match(lines[0], /7 days/);
  assert.match(lines[1], /^5%: hit in 12% of placements/);
  const base = { symbol: "TSLA", tokenDecimals: 18, maxSlippageBps: 500 };
  const withHistory = systemPrompt({ ...base, history: lines });
  assert.ok(withHistory.includes(lines[1]));
  assert.match(withHistory, /Never say which distance to choose/);
  assert.doesNotMatch(systemPrompt(base), /shakeout/i);
});
