import { test } from "node:test";
import assert from "node:assert/strict";
import { STOCK_PRICE_SCALE } from "@veilstop/shared";

import { checkProposal, parseReply, systemPrompt } from "../src/lib/copilot.ts";
import type { MarketFacts } from "../src/lib/ticket.ts";

const market: MarketFacts = { feedPrice: 39_745_500_000n, maxSlippageBps: 500, priceScale: STOCK_PRICE_SCALE, tokenDecimals: 18, usdgDecimals: 6, balance: 3n * 10n ** 18n, usdgBalance: 120n * 10n ** 6n };

const reply = (json: string) => `Here is a trailing stop on all your TSLA.\n\`\`\`json\n${json}\n\`\`\``;

test("parses a proposal, strips the block from the text and fills a ticket that passes the checks", () => {
  const r = parseReply(reply('{"proposals":[{"kind":"trail","amount":"all","stop":"","takeProfit":"","trail":"6%","slippageBps":100,"expiryDays":30,"why":"Follows the price up, sells 6% under the peak"}]}'));
  assert.equal(r.message, "Here is a trailing stop on all your TSLA.");
  assert.equal(r.proposals.length, 1);
  assert.equal(r.dropped, 0);
  const { ticket, check } = checkProposal(r.proposals[0], market);
  assert.equal(ticket.amount, "3");
  assert.equal(ticket.trail, "6");
  assert.deepEqual(check.errors, []);
  assert.deepEqual(check.legs, [{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 600 }]);
});

test("an all-balance draft without a connected wallet asks to connect instead of a parse error", () => {
  const r = parseReply(reply('{"proposals":[{"kind":"trail","amount":"all","stop":"","takeProfit":"","trail":"6","slippageBps":100,"expiryDays":7,"why":"x"}]}'));
  assert.deepEqual(checkProposal(r.proposals[0], { ...market, balance: undefined }).check.errors, ["Connect a wallet so this draft can use your whole balance"]);
});

test("the system prompt forbids calling a draft placed", () => {
  assert.match(systemPrompt({ symbol: "TSLA", tokenDecimals: 18, maxSlippageBps: 500 }), /never say an order is placed, set, locked or active/);
  // The escrow's limit is a ceiling, not the user's choice: a draft defaults to 1 percent.
  assert.match(systemPrompt({ symbol: "TSLA", tokenDecimals: 18, maxSlippageBps: 500 }), /use 100 basis points unless the user names another value, and never more than the escrow's limit of 500/);
});

test("a proposal the ticket would refuse keeps the ticket's error", () => {
  const r = parseReply(reply('{"proposals":[{"kind":"stop","amount":"1","stop":"410","takeProfit":"","trail":"","slippageBps":100,"expiryDays":7,"why":"x"}]}'));
  assert.match(checkProposal(r.proposals[0], market).check.errors[0], /would sell at once/);
});

test("drops proposals with extra keys, unknown kinds, bad expiry or junk, and never throws", () => {
  const bad = [
    '{"kind":"stop","amount":"1","stop":"380","takeProfit":"","trail":"","slippageBps":100,"expiryDays":7,"why":"x","recipient":"0xabc"}',
    '{"kind":"buy","amount":"1","stop":"","takeProfit":"","trail":"","slippageBps":100,"expiryDays":7,"why":"x"}',
    '{"kind":"stop","amount":"1","stop":"380","takeProfit":"","trail":"","slippageBps":100,"expiryDays":3,"why":"x"}',
    '{"kind":"stop","amount":"1","stop":380,"takeProfit":"","trail":"","slippageBps":100,"expiryDays":7,"why":"x"}',
  ];
  const r = parseReply(reply(`{"proposals":[${bad.join(",")}]}`));
  assert.equal(r.proposals.length, 0);
  assert.equal(r.dropped, 4);
  assert.deepEqual(parseReply("no json here").proposals, []);
  assert.equal(parseReply(reply("{not json")).dropped, 1);
  assert.equal(parseReply(reply('{"proposals":"x"}')).dropped, 1);
});

test("clause dashes in the model text become commas", () => {
  assert.equal(parseReply("Happy to draft a bracket \u2014 stop at $370 \u2014 but how many?").message, "Happy to draft a bracket, stop at $370, but how many?");
});

test("keeps at most three proposals", () => {
  const one = '{"kind":"trail","amount":"1","stop":"","takeProfit":"","trail":"5","slippageBps":100,"expiryDays":7,"why":"x"}';
  const r = parseReply(reply(`{"proposals":[${[one, one, one, one].join(",")}]}`));
  assert.equal(r.proposals.length, 3);
  assert.equal(r.dropped, 1);
});

test("the system prompt carries the live facts and the no-advice rule", () => {
  const p = systemPrompt({ symbol: "TSLA", feedPrice: market.feedPrice, balance: market.balance, tokenDecimals: 18, maxSlippageBps: 500 });
  assert.match(p, /\$397\.45/);
  assert.match(p, /3 TSLA/);
  assert.match(p, /never give investment advice/);
});

test("drafts a dip buy in USDG with its entry price and fills a buy ticket that passes the checks", () => {
  const r = parseReply(reply('{"proposals":[{"kind":"dip","amount":"50","stop":"","takeProfit":"","trail":"","entry":"$360","slippageBps":100,"expiryDays":30,"why":"Buys if TSLA falls to 360"}]}'));
  assert.equal(r.proposals.length, 1);
  const { ticket, check } = checkProposal(r.proposals[0], market);
  assert.equal(ticket.kind, "dip");
  assert.equal(ticket.amount, "50");
  assert.equal(ticket.entry, "360");
  assert.deepEqual(check.errors, []);
  assert.deepEqual(check.legs, [{ kind: 3, triggerPrice: 36_000_000_000n, slippageBps: 100, trailBps: 0 }]);
});

test("an all-balance buy spends the USDG balance, not the token balance", () => {
  const r = parseReply(reply('{"proposals":[{"kind":"breakout","amount":"all","stop":"","takeProfit":"","trail":"","entry":"420","slippageBps":100,"expiryDays":7,"why":"x"}]}'));
  const { ticket, check } = checkProposal(r.proposals[0], market);
  assert.equal(ticket.amount, "120");
  assert.deepEqual(check.errors, []);
  assert.equal(check.legs[0].kind, 4);
  assert.deepEqual(checkProposal(r.proposals[0], { ...market, usdgBalance: undefined }).check.errors, ["Connect a wallet so this draft can use your whole balance"]);
});

test("a buy draft on the wrong side of the price keeps the ticket's error, and stray sell fields never reach a buy ticket", () => {
  const dip = parseReply(reply('{"proposals":[{"kind":"dip","amount":"50","stop":"350","takeProfit":"","trail":"","entry":"410","slippageBps":100,"expiryDays":7,"why":"x"}]}')).proposals[0];
  const { ticket, check } = checkProposal(dip, market);
  assert.equal(ticket.stop, "");
  assert.match(check.errors[0], /would buy at once/);
  const breakout = parseReply(reply('{"proposals":[{"kind":"breakout","amount":"50","stop":"","takeProfit":"","trail":"","entry":"380","slippageBps":100,"expiryDays":7,"why":"x"}]}')).proposals[0];
  assert.match(checkProposal(breakout, market).check.errors[0], /would buy at once/);
});

test("a buy draft above the USDG balance is refused by the ticket", () => {
  const p = parseReply(reply('{"proposals":[{"kind":"dip","amount":"500","stop":"","takeProfit":"","trail":"","entry":"360","slippageBps":100,"expiryDays":7,"why":"x"}]}')).proposals[0];
  assert.match(checkProposal(p, market).check.errors[0], /more than your balance of 120 USDG/);
});

test("the system prompt describes buy orders in USDG and carries the USDG balance", () => {
  const p = systemPrompt({ symbol: "TSLA", feedPrice: market.feedPrice, balance: market.balance, usdgBalance: market.usdgBalance, usdgDecimals: 6, tokenDecimals: 18, maxSlippageBps: 500 });
  assert.match(p, /120(\.00)? USDG/);
  assert.match(p, /dip \(buy if the price falls to a level\)/);
  assert.match(p, /for a buy order it is the USDG to spend/);
  assert.match(p, /stop\|tp\|trail\|bracket\|dip\|breakout/);
});

test("the system prompt carries the earnings lines only when they loaded", () => {
  const base = { symbol: "TSLA", tokenDecimals: 18, maxSlippageBps: 500 };
  assert.doesNotMatch(systemPrompt(base), /Earnings/);
  assert.match(systemPrompt({ ...base, earnings: ["Earnings: TSLA reports earnings on Jan 27, 2027."] }), /Earnings: TSLA reports earnings on Jan 27, 2027\./);
});
