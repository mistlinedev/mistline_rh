import { test } from "node:test";
import assert from "node:assert/strict";

import { KIND_STOP_LOSS, KIND_TAKE_PROFIT, STOCK_PRICE_SCALE } from "@veilstop/shared";

import { formatBps, formatPrice, formatUnits, formatUsd, formatUtc, parseDecimal, percentText } from "../src/lib/units.ts";
import { ticketDistance } from "../src/lib/shakeout.ts";
import { checkTicket, describeMinOut, legText, type MarketFacts, type TicketInput } from "../src/lib/ticket.ts";
import { orderStatus, STATUS_CANCELLED, STATUS_EXECUTED, STATUS_OPEN, type MarketGates } from "../src/lib/status.ts";

test("parseDecimal takes plain decimals and refuses everything else", () => {
  assert.deepEqual(parseDecimal("0.04", 18), { value: 40_000_000_000_000_000n });
  assert.deepEqual(parseDecimal(" 1,000.5 ", 2), { value: 100_050n });
  assert.deepEqual(parseDecimal("12.", 2), { value: 1_200n });
  assert.deepEqual(parseDecimal("", 18), { error: "Enter an amount" });
  assert.deepEqual(parseDecimal("1e3", 18), { error: "Use digits and one decimal point" });
  assert.deepEqual(parseDecimal("-1", 18), { error: "Use digits and one decimal point" });
  assert.deepEqual(parseDecimal("0.001", 2), { error: "At most 2 decimals" });
  assert.deepEqual(parseDecimal("0.00", 2), { error: "Must be more than zero" });
});

test("formatters round down and use no locale", () => {
  assert.equal(formatUnits(15_272_675n, 6, 2), "15.27");
  assert.equal(formatUnits(2_003_521_958_530n, 6, 2), "2,003,521.95");
  assert.equal(formatUnits(40_000_000_000_000_000n, 18), "0.04");
  assert.equal(formatUnits(5n * 10n ** 18n, 18), "5");
  assert.equal(formatPrice(38_296_610_478n), "382.96");
  assert.equal(formatPrice(38_300_000_000n), "383.00");
  assert.equal(formatUsd(38_300_000n, 6), "38.30");
  assert.equal(formatUnits(0n, 6, 2, 2), "0.00");
  assert.equal(formatBps(100), "1%");
  assert.equal(formatBps(25), "0.25%");
  assert.equal(formatUtc(1_795_583_483), "Wed 25 Nov 2026, 05:11 UTC");
});

const market: MarketFacts = {
  feedPrice: 38_250_000_000n,
  maxSlippageBps: 500,
  priceScale: STOCK_PRICE_SCALE,
  tokenDecimals: 18,
  usdgDecimals: 6,
  balance: 10n ** 17n,
};
const ticket = (over: Partial<TicketInput>): TicketInput => ({ kind: "stop", amount: "0.04", stop: "378", takeProfit: "", trail: "", entry: "", slippageBps: 100, ...over });

test("buy tickets spend USDG, seal one buy leg and floor the tokens received", () => {
  const funded: MarketFacts = { ...market, usdgBalance: 50_000_000n };
  const dip = checkTicket(ticket({ kind: "dip", amount: "38.25", stop: "", entry: "370" }), funded);
  assert.deepEqual(dip.errors, []);
  assert.equal(dip.amount, 38_250_000n);
  assert.deepEqual(dip.legs, [{ kind: 3, triggerPrice: 37_000_000_000n, slippageBps: 100, trailBps: 0 }]);
  // 38.25 USDG at a 370 trigger with 1% slippage buys at least 0.10234 TSLA.
  assert.equal(dip.minOuts[0], 102_344_594_594_594_594n);
  assert.equal(describeMinOut(dip.legs[0], dip.minOuts[0], 6), "Dip buy filled at $370.00: at least 0.1023 TSLA");
  assert.equal(legText(3, 37_000_000_000n), "Buy at or below $370.00");
  assert.equal(legText(4, 40_000_000_000n), "Buy at or above $400.00");

  const breakout = checkTicket(ticket({ kind: "breakout", amount: "20", stop: "", entry: "400" }), funded);
  assert.equal(breakout.legs[0].kind, 4);
  assert.match(checkTicket(ticket({ kind: "dip", amount: "20", stop: "", entry: "390" }), funded).errors[0], /would buy at once/);
  assert.match(checkTicket(ticket({ kind: "breakout", amount: "20", stop: "", entry: "380" }), funded).errors[0], /would buy at once/);
  assert.match(checkTicket(ticket({ kind: "dip", amount: "60", stop: "", entry: "370" }), funded).errors[0], /more than your balance of 50 USDG/);
  assert.match(checkTicket(ticket({ kind: "dip", amount: "20", stop: "", entry: "" }), funded).errors[0], /Buy price/);
});

test("a trailing stop seals its trail and shows where it fires today", () => {
  const c = checkTicket(ticket({ kind: "trail", stop: "", trail: "5" }), market);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.legs, [{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 }]);
  // 5% below 382.50 is 363.375, rounded down to the feed's 8 decimals.
  assert.deepEqual(c.minOuts, [(4n * 10n ** 16n * 36_337_500_000n * 9_900n) / (10n ** 20n * 10_000n)]);
  assert.match(describeMinOut(c.legs[0], c.minOuts[0], 6, market.feedPrice), /Trailing stop 5%: fills near \$363\.37/);
  assert.equal(legText(2, 0n, 500, 42_000_000_000n), "Trailing stop 5% from peak $420.00");
  assert.match(checkTicket(ticket({ kind: "trail", trail: "0.05" }), market).errors[0], /Trail must be from 0.1% to 50%/);
  assert.match(checkTicket(ticket({ kind: "trail", trail: "60" }), market).errors[0], /Trail must be from 0.1% to 50%/);
  assert.match(checkTicket(ticket({ kind: "trail", trail: "" }), market).errors[0], /Trail: Enter a percentage/);
  assert.match(checkTicket(ticket({ kind: "trail", trail: "0.5" }), market).warnings[0], /under 1%/);
});

test("a stop below the price passes and its floor matches the escrow's minOutFor", () => {
  const c = checkTicket(ticket({}), market);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.legs, [{ kind: KIND_STOP_LOSS, triggerPrice: 37_800_000_000n, slippageBps: 100, trailBps: 0 }]);
  // 0.04 TSLA at 378 USD minus 1% = 14.9688 USDG, the same as the escrow at the same price.
  assert.deepEqual(c.minOuts, [14_968_800n]);
});

test("triggers that would fill at once are refused", () => {
  assert.match(checkTicket(ticket({ stop: "382.5" }), market).errors[0], /would sell at once/);
  assert.match(checkTicket(ticket({ kind: "tp", takeProfit: "380" }), market).errors[0], /would sell at once/);
  assert.deepEqual(checkTicket(ticket({ stop: "382.49" }), market).errors, []);
});

test("a bracket needs the stop below the take-profit and makes two legs", () => {
  const ok = checkTicket(ticket({ kind: "bracket", stop: "370", takeProfit: "400" }), market);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.legs.map((l) => l.kind), [KIND_STOP_LOSS, KIND_TAKE_PROFIT]);
  const bad = checkTicket(ticket({ kind: "bracket", stop: "400", takeProfit: "390" }), { ...market, feedPrice: undefined });
  assert.ok(bad.errors.includes("The stop price must be below the take-profit price"));
  assert.deepEqual(bad.legs, []);
});

test("amount, balance and slippage limits", () => {
  assert.match(checkTicket(ticket({ amount: "0.2" }), market).errors[0], /more than your balance/);
  assert.match(checkTicket(ticket({ slippageBps: 501 }), market).errors[0], /above the market's limit of 5%/);
  assert.deepEqual(checkTicket(ticket({ slippageBps: 500 }), market).errors, []);
  assert.match(checkTicket(ticket({ stop: "378.001" }), market).errors[0], /Stop price: At most 2 decimals/);
});

const open: MarketGates = { enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true };

test("orderStatus follows the escrow's gates in order", () => {
  assert.equal(orderStatus(STATUS_EXECUTED, 10n, 100n, open).label, "Executed");
  assert.equal(orderStatus(STATUS_CANCELLED, 10n, 5n, open).canCancel, false);
  assert.equal(orderStatus(STATUS_OPEN, 10n, 11n, open).label, "Expired");
  assert.equal(orderStatus(STATUS_OPEN, 10n, 10n, open).label, "Open");
  assert.equal(orderStatus(STATUS_OPEN, 10n, 5n, { ...open, fresh: false }).label, "Queued");
  assert.match(orderStatus(STATUS_OPEN, 10n, 5n, { ...open, withinBand: false }).detail, /pool price/);
  assert.equal(orderStatus(STATUS_OPEN, 10n, 5n, { ...open, enabled: false }).label, "Market off");
});

test("an open order says it is watched only while an agent is online", () => {
  assert.equal(orderStatus(STATUS_OPEN, 10n, 5n, open, true).detail, "Watching the trigger");
  const offline = orderStatus(STATUS_OPEN, 10n, 5n, open, false);
  assert.equal(offline.tone, "wait");
  assert.match(offline.detail, /agent is offline/);
  assert.doesNotMatch(orderStatus(STATUS_OPEN, 10n, 5n, open).detail, /Watching/);
  assert.doesNotMatch(orderStatus(STATUS_OPEN, 10n, 5n, undefined, false).detail, /Watching/);
  // Market gates still come first: a stale feed is the reason even with the agent offline.
  assert.equal(orderStatus(STATUS_OPEN, 10n, 5n, { ...open, fresh: false }, false).label, "Queued");
});

test("the escrow's caps refuse a ticket above the per-order limit, over the open limit, or on a closed side", () => {
  const capped: MarketFacts = {
    ...market,
    balance: 10n * 10n ** 18n,
    usdgBalance: 10_000n * 10n ** 6n,
    caps: {
      sell: { maxOrder: 2n * 10n ** 18n, maxOpen: 5n * 10n ** 18n, minOrder: 0n },
      buy: { maxOrder: 500n * 10n ** 6n, maxOpen: 0n, minOrder: 0n },
      openSell: 4n * 10n ** 18n,
      openBuy: 0n,
    },
  };
  const sell = (amount: string): TicketInput => ({ kind: "stop", amount, stop: "380", takeProfit: "", trail: "", entry: "", slippageBps: 100 });
  assert.deepEqual(checkTicket(sell("1"), capped).errors, []);
  assert.match(checkTicket(sell("2.5"), capped).errors.join(), /per-order limit of 2/);
  assert.match(checkTicket(sell("1.5"), capped).errors.join(), /open limit of 5 is nearly used, 1 is left/);
  const buy: TicketInput = { kind: "dip", amount: "100", stop: "", takeProfit: "", trail: "", entry: "350", slippageBps: 100 };
  assert.match(checkTicket(buy, capped).errors.join(), /takes no new buy orders/);
  assert.deepEqual(checkTicket(sell("1.5"), { ...capped, caps: undefined }).errors, [], "an escrow without caps adds no limit");
});

test("a comma is a thousands separator only in real groups, so a comma decimal is refused", () => {
  assert.deepEqual(parseDecimal("1,250.5", 2), { value: 125050n });
  assert.deepEqual(parseDecimal("12,000", 0), { value: 12000n });
  for (const bad of ["2,5", "0,5", "100,50", "420,50", "1,25,000", ",5"]) {
    assert.deepEqual(parseDecimal(bad, 2), { error: "Use a dot for decimals, for example 2.5" }, bad);
  }
});

test("the trail field reads a comma as the decimal point, since a percent under 100 has no thousands groups", () => {
  assert.equal(percentText("2,5"), "2.5");
  assert.equal(percentText(" 0,75 "), "0.75");
  assert.equal(percentText("12,5"), "12.5");
  assert.equal(percentText("2.5"), "2.5");
  for (const left of ["125,5", ",5", "2,5,1", "2,"]) assert.equal(percentText(left), left.trim(), left);
  const trail: TicketInput = { kind: "trail", amount: "0.1", stop: "", takeProfit: "", trail: "2,5", entry: "", slippageBps: 100 };
  const r = checkTicket(trail, market);
  assert.deepEqual(r.errors, []);
  assert.equal(r.legs[0].trailBps, 250, "2,5 is 2.5 percent, never 25");
  assert.deepEqual(ticketDistance("trail", "", "2,5"), { kind: "trail", pct: 2.5 });
  assert.match(checkTicket({ ...trail, trail: ",5" }, market).errors.join(), /Trail: Use a dot for decimals/);
  assert.match(checkTicket({ ...trail, kind: "stop", trail: "", stop: "380,5" }, market).errors.join(), /Use a dot for decimals/, "price fields still refuse a decimal comma");
});

test("a stale feed still refuses a trigger the last price already crossed, as filling at the next fresh price", () => {
  const stale: MarketFacts = { ...market, feedPrice: undefined, lastFeedPrice: 400n * 10n ** 8n };
  const stop: TicketInput = { kind: "stop", amount: "0.1", stop: "500", takeProfit: "", trail: "", entry: "", slippageBps: 100 };
  const r = checkTicket(stop, stale);
  assert.match(r.errors.join(), /at or above the last published \$400\.00, so it would sell at the next fresh price/);
  const ok = checkTicket({ ...stop, stop: "380" }, stale);
  assert.deepEqual(ok.errors, []);
  assert.match(ok.warnings.join(), /The feed is stale/);
  const dip: TicketInput = { kind: "dip", amount: "10", stop: "", takeProfit: "", trail: "", entry: "500", slippageBps: 100 };
  assert.match(checkTicket(dip, { ...stale, usdgBalance: 100n * 10n ** 6n }).errors.join(), /would buy at the next fresh price/);
});

test("absurd prices and amounts are refused in the ticket instead of failing later", () => {
  const tp: TicketInput = { kind: "tp", amount: "0.1", stop: "", takeProfit: "1" + "0".repeat(75), trail: "", entry: "", slippageBps: 100 };
  assert.match(checkTicket(tp, market).errors.join(), /Take-profit price: above \$10,000,000/);
  assert.match(checkTicket({ ...tp, takeProfit: "500", amount: "9".repeat(60) }, { ...market, balance: undefined }).errors.join(), /Amount: too large/);
});
