// The open parts of V6-09 and V6-12: the ticket warns when an
// amount is large against the pool, and the order list says when an open order can never fill
// because the escrow stored a lower slippage limit with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { STOCK_PRICE_SCALE } from "@veilstop/shared";

import { depthCost, MAX_TICK, MIN_TICK, poolPriceOf, quoteExactIn, sqrtRatioAtTick, wordOf, type PoolBook } from "../src/lib/pool-quote.ts";
import { openSlippageProblem, slippageLimitProblem, STATUS_CANCELLED, STATUS_OPEN } from "../src/lib/status.ts";
import { checkTicket, depthWarning, type MarketFacts, type TicketInput } from "../src/lib/ticket.ts";

// --- pool quotes ------------------------------------------------------------------------------------

test("sqrtRatioAtTick matches the float formula at every bit of the tick and the range ends", () => {
  assert.equal(sqrtRatioAtTick(0), 1n << 96n);
  assert.equal(sqrtRatioAtTick(MIN_TICK), 4295128739n);
  assert.equal(sqrtRatioAtTick(MAX_TICK), 1461446703485210103287273052203988822378723970342n);
  for (let bit = 0; bit < 20; bit++) {
    for (const tick of [1 << bit, -(1 << bit), (1 << bit) + 7, -((1 << bit) + 7)]) {
      if (tick > MAX_TICK || tick < MIN_TICK) continue;
      const exact = Number(sqrtRatioAtTick(tick)) / 2 ** 96;
      const float = Math.sqrt(1.0001 ** tick);
      assert.ok(Math.abs(exact / float - 1) < 1e-9, `tick ${tick}: ${exact} against ${float}`);
    }
  }
  assert.throws(() => sqrtRatioAtTick(MAX_TICK + 1));
});

interface Fixture {
  source: string;
  stockIsToken0: boolean;
  sqrtPriceX96: string;
  tick: number;
  liquidity: string;
  fee: number;
  tickSpacing: number;
  words: Array<[number, string]>;
  liquidityNet: Array<[number, string]>;
  quotes: Array<{ side: "sell" | "buy"; amountIn: string; amountOut: string }>;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/tsla-pool-mainnet.json", import.meta.url), "utf8")) as Fixture;
const mainnetBook: PoolBook = {
  sqrtPriceX96: BigInt(fixture.sqrtPriceX96),
  tick: fixture.tick,
  liquidity: BigInt(fixture.liquidity),
  fee: fixture.fee,
  tickSpacing: fixture.tickSpacing,
  words: new Map(fixture.words.map(([w, b]) => [w, BigInt(b)])),
  liquidityNet: new Map(fixture.liquidityNet.map(([t, n]) => [t, BigInt(n)])),
};

test("a local quote equals QuoterV2 to the unit on a real mainnet pool, in both directions", () => {
  assert.ok(fixture.quotes.length >= 6, fixture.source);
  for (const q of fixture.quotes) {
    // Selling the stock swaps it in, buying swaps USDG in.
    const zeroForOne = q.side === "sell" ? fixture.stockIsToken0 : !fixture.stockIsToken0;
    const local = quoteExactIn(mainnetBook, zeroForOne, BigInt(q.amountIn));
    assert.equal(local.amountOut, BigInt(q.amountOut), `${q.side} ${q.amountIn}`);
    assert.equal(local.complete, true);
  }
});

const SPACING = 60;
/** One position of `liquidity` from `lower` to `upper`, the shape the testnet seed uses. */
function singleRange(lower: number, upper: number, tick: number, liquidity: bigint): PoolBook {
  const words = new Map<number, bigint>();
  const set = (t: number) => {
    const c = t / SPACING;
    const w = wordOf(c);
    words.set(w, (words.get(w) ?? 0n) | (1n << BigInt(c - w * 256)));
  };
  set(lower);
  set(upper);
  const center = wordOf(Math.floor(tick / SPACING));
  for (let d = -2; d <= 2; d++) if (!words.has(center + d)) words.set(center + d, 0n);
  return {
    sqrtPriceX96: sqrtRatioAtTick(tick),
    tick,
    liquidity: tick >= lower && tick < upper ? liquidity : 0n,
    fee: 3000,
    tickSpacing: SPACING,
    words,
    liquidityNet: new Map([
      [lower, liquidity],
      [upper, -liquidity],
    ]),
  };
}

test("a swap that leaves the read words or runs past the last liquidity is not complete", () => {
  // Liquidity from -600 to 600 only. Token1 in pushes the price up to 600, then nothing is left to buy.
  const book = singleRange(-600, 600, 0, 10n ** 18n);
  const small = quoteExactIn(book, false, 10n ** 15n);
  assert.equal(small.complete, true);
  const huge = quoteExactIn(book, false, 10n ** 20n);
  assert.equal(huge.complete, false);
  assert.ok(huge.amountIn < 10n ** 20n);
  // With every word read, the walk ends at the price limit with input left over.
  const everyWord = { ...book, words: new Map(book.words) };
  for (let w = wordOf(Math.floor(MIN_TICK / SPACING)) - 1; w <= wordOf(Math.floor(MAX_TICK / SPACING)) + 1; w++) if (!everyWord.words.has(w)) everyWord.words.set(w, 0n);
  const toLimit = quoteExactIn(everyWord, false, 10n ** 20n);
  assert.equal(toLimit.complete, false);
  assert.ok(toLimit.amountIn < 10n ** 20n);
  // A book with no words read cannot quote anything.
  assert.equal(quoteExactIn({ ...book, words: new Map() }, true, 1_000n).complete, false);
});

test("the depth cost is the fee for a small order and grows with size", () => {
  const scale = STOCK_PRICE_SCALE;
  // TSLA-like pool, stock as token1, price near 400 USDG: tick 216793 as seeded on testnet.
  const book = singleRange(214_560, 219_060, 216_780, 2n * 10n ** 15n);
  const price = poolPriceOf(book.sqrtPriceX96, false, scale);
  assert.ok(price > 380n * 10n ** 8n && price < 420n * 10n ** 8n, String(price));
  const tiny = depthCost(book, false, scale, false, 10n ** 15n)!;
  assert.equal(tiny.fills, true);
  assert.ok(tiny.costBps >= 30 && tiny.costBps <= 31, `0.3 percent fee, got ${tiny.costBps}`);
  const big = depthCost(book, false, scale, false, 5n * 10n ** 18n)!;
  assert.ok(big.costBps > tiny.costBps, `${big.costBps}`);
  const buy = depthCost(book, false, scale, true, 1_000_000_000n)!;
  assert.ok(buy.fills && buy.costBps >= 30);
  assert.equal(depthCost(book, false, scale, false, 0n), undefined);
});

// --- the ticket warning ---------------------------------------------------------------------------

const facts = (book: PoolBook): MarketFacts => ({
  feedPrice: poolPriceOf(book.sqrtPriceX96, false, STOCK_PRICE_SCALE),
  maxSlippageBps: 500,
  priceScale: STOCK_PRICE_SCALE,
  tokenDecimals: 18,
  usdgDecimals: 6,
  pool: { book, stockIsToken0: false },
  symbol: "TSLA",
});
const ticket = (over: Partial<TicketInput>): TicketInput => ({ kind: "trail", amount: "0.01", stop: "", takeProfit: "", trail: "5", entry: "", slippageBps: 100, ...over });

test("V6-09: the ticket warns when the amount would use more than the chosen slippage at today's depth", () => {
  const book = singleRange(214_560, 219_060, 216_780, 4n * 10n ** 15n);
  const small = checkTicket(ticket({ amount: "0.01" }), facts(book));
  assert.deepEqual(small.errors, []);
  assert.deepEqual(small.warnings, []);
  const cost = depthCost(book, false, STOCK_PRICE_SCALE, false, 3n * 10n ** 18n)!;
  assert.ok(cost.costBps > 100 && cost.costBps < 200, `3 TSLA costs ${cost.costBps} bps in this pool`);
  const large = checkTicket(ticket({ amount: "3" }), facts(book));
  assert.deepEqual(large.errors, []);
  assert.equal(large.legs.length, 1, "a warning, not a refusal");
  assert.equal(large.warnings.length, 1);
  assert.match(large.warnings[0], /^At the pool's depth today this amount fills about 1\.\d+% under the pool price, fee included, more than the 1% slippage you picked/);
  // The same amount with 2 percent slippage fits.
  assert.deepEqual(checkTicket(ticket({ amount: "3", slippageBps: 200 }), facts(book)).warnings, []);
  // A buy that the pool cannot take at all.
  const tooBig = checkTicket(ticket({ kind: "dip", amount: "1000000", trail: "", entry: "300" }), { ...facts(book), usdgBalance: 10n ** 13n });
  assert.match(tooBig.warnings.join(" "), /The pool does not hold enough TSLA near today's price to take this amount/);
  // Without a pool read the ticket says nothing about depth.
  assert.deepEqual(checkTicket(ticket({ amount: "3" }), { ...facts(book), pool: undefined }).warnings, []);
  assert.equal(depthWarning(book, false, STOCK_PRICE_SCALE, false, 3n * 10n ** 18n, 100, "TSLA"), large.warnings[0]);
});

test("the ticket says when the pool fee alone is at or above the slippage, not to try a smaller amount", () => {
  const book = singleRange(214_560, 219_060, 216_780, 4n * 10n ** 15n);
  // The pool fee is 0.3 percent, so 0.3 percent slippage leaves nothing for price impact.
  for (const slippageBps of [10, 30]) {
    for (const amount of [10n ** 15n, 10n ** 16n, 3n * 10n ** 18n]) {
      const warning = depthWarning(book, false, STOCK_PRICE_SCALE, false, amount, slippageBps, "TSLA");
      assert.equal(warning, `The pool fee alone is 0.3%, at or above the ${slippageBps / 100}% slippage you picked, so the order would not fill at any size. Pick a slippage above the pool fee.`);
      assert.doesNotMatch(warning!, /smaller amount/);
    }
  }
  // Above the fee the size warning comes back for a large amount only.
  assert.equal(depthWarning(book, false, STOCK_PRICE_SCALE, false, 10n ** 15n, 50, "TSLA"), null);
  assert.match(depthWarning(book, false, STOCK_PRICE_SCALE, false, 3n * 10n ** 18n, 50, "TSLA")!, /Try a smaller amount or a higher slippage/);
});

// --- the order list ------------------------------------------------------------------------------

test("V6-12: an open order sealed above the limit the escrow stored with it is called out", () => {
  const stop = { kind: 0, slippageBps: 200 };
  const tp = { kind: 1, slippageBps: 200 };
  assert.equal(slippageLimitProblem([stop], 200, "TSLA"), null, "at the limit is fine");
  assert.equal(slippageLimitProblem([stop], undefined, "TSLA"), null, "no limit read yet");
  assert.equal(slippageLimitProblem([undefined], 50, "TSLA"), null, "no record in this browser");
  const whole = slippageLimitProblem([stop, tp], 100, "TSLA")!;
  assert.equal(whole.neverFills, true);
  assert.equal(
    whole.message,
    "This order can never fill. It was sealed with 2% slippage, but the escrow stored a 1% limit for it when it was created and refuses anything above that for the order's whole life. Cancel it to get your TSLA back and place it again with 1% or less.",
  );
  assert.match(slippageLimitProblem([{ kind: 3, slippageBps: 100 }], 50, "USDG")!.message, /get your USDG back and place it again with 0\.5% or less/);
  const oneLeg = slippageLimitProblem([stop, { kind: 1, slippageBps: 50 }], 100, "TSLA")!;
  assert.equal(oneLeg.neverFills, false);
  assert.match(oneLeg.message, /^The stop-loss leg of this order can never fill\. .* The other leg still works\./);
  const unknownOther = slippageLimitProblem([undefined, { kind: 2, slippageBps: 200 }], 100, "TSLA")!;
  assert.equal(unknownOther.neverFills, false);
  assert.match(unknownOther.message, /^The trailing stop leg .* no record of the other leg/);
});

test("an expired open order shows Expired, not the slippage limit problem", () => {
  const legs = [{ kind: 0, slippageBps: 200 }];
  assert.equal(openSlippageProblem(STATUS_OPEN, 1000n, 999n, legs, 100, "TSLA")?.neverFills, true, "live order");
  assert.equal(openSlippageProblem(STATUS_OPEN, 1000n, 1000n, legs, 100, "TSLA")?.neverFills, true, "at the expiry second it still counts as live");
  assert.equal(openSlippageProblem(STATUS_OPEN, 1000n, 1001n, legs, 100, "TSLA"), null, "expired");
  assert.equal(openSlippageProblem(STATUS_CANCELLED, 1000n, 999n, legs, 100, "TSLA"), null, "not open");
});
