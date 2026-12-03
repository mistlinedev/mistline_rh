// The order ticket's rules in one pure module: what the escrow would refuse, what would fill at
// once, and the legs to seal. The page renders these sentences as they are.
import {
  isBuyKind,
  KIND_BUY_LIMIT,
  KIND_BUY_STOP,
  KIND_STOP_LOSS,
  KIND_TAKE_PROFIT,
  KIND_TRAILING_STOP,
  minOutFor,
  minOutForBuy,
  trailTriggerPrice,
  type OrderParams,
} from "@veilstop/shared";

import { depthCost, type PoolBook } from "./pool-quote.ts";
import { formatBps, formatPrice, formatUnits, parseDecimal, percentText } from "./units.ts";

export type SellTicketKind = "stop" | "tp" | "trail" | "bracket";
export type BuyTicketKind = "dip" | "breakout";
export type TicketKind = SellTicketKind | BuyTicketKind;

/** Dip and breakout tickets escrow USDG and buy the stock token, the others escrow the token and sell it. */
export const isBuyTicket = (kind: TicketKind): kind is BuyTicketKind => kind === "dip" || kind === "breakout";

export interface TicketInput {
  kind: TicketKind;
  /** Stock Token amount to sell, or USDG amount to spend on a buy ticket. */
  amount: string;
  stop: string;
  takeProfit: string;
  /** Trailing distance in percent, for example "5" or "2.5". */
  trail: string;
  /** Buy trigger in USD for dip and breakout tickets. */
  entry: string;
  slippageBps: number;
}

/** Smallest and largest trail the ticket accepts, in basis points. The escrow allows 1 to 9999. */
export const MIN_TRAIL_BPS = 10;
export const MAX_TRAIL_BPS = 5_000;

export interface MarketFacts {
  /** Fresh Chainlink price, 8 decimals. Undefined while loading or stale. */
  feedPrice?: bigint;
  /** The last price the feed published, fresh or not. Lets a stale feed still catch a trigger that would fill at the next fresh price. */
  lastFeedPrice?: bigint;
  maxSlippageBps: number;
  priceScale: bigint;
  tokenDecimals: number;
  usdgDecimals: number;
  /** Wallet balance of the Stock Token in base units. Undefined when not connected. */
  balance?: bigint;
  /** Wallet balance of USDG in base units, used by buy tickets. Undefined when not connected. */
  usdgBalance?: bigint;
  /** The escrow's exposure limits for this market. Undefined on an escrow without caps. minOrder is 0n when the escrow has no minimum. */
  caps?: {
    sell: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint };
    buy: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint };
    openSell: bigint;
    openBuy: bigint;
  };
  /** The market's pool as read now, for the depth warning (audit V6-09). Undefined until read. */
  pool?: { book: PoolBook; stockIsToken0: boolean };
  /** Stock symbol for the depth warning. */
  symbol?: string;
}

export interface TicketCheck {
  errors: string[];
  warnings: string[];
  amount?: bigint;
  legs: OrderParams[];
  /**
   * Least USDG each sell leg pays out at its trigger, or least Stock Token a buy leg receives, same
   * order as `legs`. For a trailing stop the trigger is the trail below today's price, which moves up
   * with every new peak.
   */
  minOuts: bigint[];
}

const FEED_DECIMALS = 8;
/** Highest price the ticket takes, $10,000,000 in feed units. */
const MAX_PRICE = 10_000_000n * 10n ** 8n;
/** Amounts at or above 2^128 are refused before they reach the escrow's uint256 math. */
const MAX_AMOUNT = 1n << 128n;

export function checkTicket(input: TicketInput, market: MarketFacts): TicketCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const legs: OrderParams[] = [];

  const buy = isBuyTicket(input.kind);
  const decimals = buy ? market.usdgDecimals : market.tokenDecimals;
  const held = buy ? market.usdgBalance : market.balance;
  const amount = parseDecimal(input.amount, decimals);
  if ("error" in amount) errors.push(`Amount: ${amount.error}`);
  else if (amount.value >= MAX_AMOUNT) errors.push("Amount: too large");
  else if (held !== undefined && amount.value > held) {
    errors.push(`Amount is more than your balance of ${formatUnits(held, decimals)}${buy ? " USDG" : ""}`);
  }
  if (market.caps && "value" in amount) {
    const side = buy ? market.caps.buy : market.caps.sell;
    const open = buy ? market.caps.openBuy : market.caps.openSell;
    const unit = buy ? " USDG" : "";
    if (side.maxOpen === 0n) errors.push(`This market takes no new ${buy ? "buy" : "sell"} orders for now`);
    else if (amount.value > side.maxOrder) errors.push(`Amount is above the per-order limit of ${formatUnits(side.maxOrder, decimals)}${unit}`);
    else if (amount.value < side.minOrder) errors.push(`Amount is below the per-order minimum of ${formatUnits(side.minOrder, decimals, decimals)}${unit}`);
    else if (open + amount.value > side.maxOpen) {
      const left = side.maxOpen > open ? side.maxOpen - open : 0n;
      errors.push(`The market's open limit of ${formatUnits(side.maxOpen, decimals)}${unit} is nearly used, ${formatUnits(left, decimals)}${unit} is left`);
    }
  }

  if (!Number.isInteger(input.slippageBps) || input.slippageBps < 0) errors.push("Slippage must be a whole number of basis points");
  else if (input.slippageBps > market.maxSlippageBps) {
    errors.push(`Slippage is above the market's limit of ${market.maxSlippageBps / 100}%`);
  }

  const price = (text: string, label: string): bigint | undefined => {
    const p = parseDecimal(text, FEED_DECIMALS - 6);
    if ("error" in p) {
      errors.push(`${label}: ${p.error.replace("an amount", "a price")}`);
      return undefined;
    }
    const value = p.value * 10n ** 6n;
    if (value > MAX_PRICE) {
      errors.push(`${label}: above $${formatPrice(MAX_PRICE)}`);
      return undefined;
    }
    return value;
  };
  const stop = input.kind === "stop" || input.kind === "bracket" ? price(input.stop, "Stop price") : undefined;
  const takeProfit = input.kind === "tp" || input.kind === "bracket" ? price(input.takeProfit, "Take-profit price") : undefined;
  let trailBps: number | undefined;
  if (input.kind === "trail") {
    const t = parseDecimal(percentText(input.trail), 2);
    if ("error" in t) errors.push(`Trail: ${t.error.replace("an amount", "a percentage")}`);
    else if (t.value < BigInt(MIN_TRAIL_BPS) || t.value > BigInt(MAX_TRAIL_BPS)) {
      errors.push(`Trail must be from ${formatBps(MIN_TRAIL_BPS)} to ${formatBps(MAX_TRAIL_BPS)}`);
    } else trailBps = Number(t.value);
  }

  const entry = buy ? price(input.entry, input.kind === "dip" ? "Buy price" : "Breakout price") : undefined;
  if (entry !== undefined) legs.push({ kind: input.kind === "dip" ? KIND_BUY_LIMIT : KIND_BUY_STOP, triggerPrice: entry, slippageBps: input.slippageBps, trailBps: 0 });
  if (stop !== undefined) legs.push({ kind: KIND_STOP_LOSS, triggerPrice: stop, slippageBps: input.slippageBps, trailBps: 0 });
  if (takeProfit !== undefined) legs.push({ kind: KIND_TAKE_PROFIT, triggerPrice: takeProfit, slippageBps: input.slippageBps, trailBps: 0 });
  if (trailBps !== undefined) legs.push({ kind: KIND_TRAILING_STOP, triggerPrice: 0n, slippageBps: input.slippageBps, trailBps });
  if (trailBps !== undefined && trailBps < 100) {
    warnings.push("The Chainlink feed moves in steps of about 0.5%, so a trail under 1% may fill on normal price noise");
  }

  if (stop !== undefined && takeProfit !== undefined && stop >= takeProfit) {
    errors.push("The stop price must be below the take-profit price");
  }

  // With a stale feed the order cannot fill now, but a trigger already crossed by the last price
  // fills at the next fresh price, so the same checks run on that price.
  const feed = market.feedPrice ?? market.lastFeedPrice;
  const stale = market.feedPrice === undefined && feed !== undefined;
  const priceWord = stale ? "last published" : "current";
  const when = stale ? "at the next fresh price" : "at once";
  if (stale && legs.length > 0) warnings.push("The feed is stale, so nothing fills until the next fresh price, usually the next US market session");
  if (feed !== undefined) {
    if (stop !== undefined && feed <= stop) {
      errors.push(`The stop at $${formatPrice(stop)} is at or above the ${priceWord} $${formatPrice(feed)}, so it would sell ${when}`);
    }
    if (takeProfit !== undefined && feed >= takeProfit) {
      errors.push(`The take-profit at $${formatPrice(takeProfit)} is at or below the ${priceWord} $${formatPrice(feed)}, so it would sell ${when}`);
    }
    if (entry !== undefined && input.kind === "dip" && feed <= entry) {
      errors.push(`The buy price $${formatPrice(entry)} is at or above the ${priceWord} $${formatPrice(feed)}, so it would buy ${when}`);
    }
    if (entry !== undefined && input.kind === "breakout" && feed >= entry) {
      errors.push(`The breakout price $${formatPrice(entry)} is at or below the ${priceWord} $${formatPrice(feed)}, so it would buy ${when}`);
    }
    if (stop !== undefined && feed > stop && (feed - stop) * 1000n < feed) {
      warnings.push("The stop is within 0.1% of the current price and may fill on normal price noise");
    }
  } else if (legs.length > 0) {
    warnings.push("The current price is not loaded, so the ticket cannot check whether a trigger would fill at once");
  }

  const minOuts =
    "value" in amount && errors.length === 0
      ? legs.map((leg) =>
          isBuyKind(leg.kind)
            ? minOutForBuy(amount.value, leg.triggerPrice, leg.slippageBps, market.priceScale)
            : minOutFor(amount.value, legTriggerNow(leg, feed), leg.slippageBps, market.priceScale),
        )
      : [];

  if ("value" in amount && errors.length === 0 && legs.length > 0 && market.pool) {
    const warning = depthWarning(market.pool.book, market.pool.stockIsToken0, market.priceScale, buy, amount.value, input.slippageBps, market.symbol ?? "the stock");
    if (warning) warnings.push(warning);
  }

  return { errors, warnings, amount: "value" in amount ? amount.value : undefined, legs: errors.length === 0 ? legs : [], minOuts };
}

/**
 * A sentence when the pool as it is now could not fill `amount` within `slippageBps` (audit V6-09),
 * null when it could. The cost is measured against the pool's own price, fee included, so it is the
 * part of the slippage the order's size uses up. At the trigger the pool sits elsewhere and the
 * mirror or traders may have refilled it, so this is a warning, not a refusal. When the pool fee
 * alone is at or above the slippage no amount fits, so the sentence says that instead of asking for
 * a smaller amount.
 */
export function depthWarning(book: PoolBook, stockIsToken0: boolean, priceScale: bigint, buy: boolean, amount: bigint, slippageBps: number, symbol: string): string | null {
  const cost = depthCost(book, stockIsToken0, priceScale, buy, amount);
  if (!cost) return null;
  if (!cost.fills) {
    return `The pool does not hold enough ${buy ? symbol : "USDG"} near today's price to take this amount, so the order could not fill at this size. Try a smaller amount.`;
  }
  if (cost.costBps <= slippageBps) return null;
  // book.fee is in pips (1/100 of a basis point), 3000 is 0.3 percent.
  if (book.fee >= slippageBps * 100) {
    return `The pool fee alone is ${formatBps(book.fee / 100)}, at or above the ${formatBps(slippageBps)} slippage you picked, so the order would not fill at any size. Pick a slippage above the pool fee.`;
  }
  const side = buy ? "over" : "under";
  return `At the pool's depth today this amount fills about ${formatBps(cost.costBps)} ${side} the pool price, fee included, more than the ${formatBps(slippageBps)} slippage you picked, so it would not fill at its trigger unless the pool deepens. Try a smaller amount or a higher slippage.`;
}

/**
 * The payout floor at the trigger, in words. The escrow computes the floor from the fresh price
 * at fill time, so after a gap past the trigger the floor follows that price instead.
 */
export function describeMinOut(leg: OrderParams, minOut: bigint, usdgDecimals: number, feedPrice?: bigint, tokenDecimals = 18, symbol = "TSLA"): string {
  if (isBuyKind(leg.kind)) {
    const what = leg.kind === KIND_BUY_LIMIT ? "Dip buy" : "Breakout buy";
    return `${what} filled at $${formatPrice(leg.triggerPrice)}: at least ${formatUnits(minOut, tokenDecimals, 4, 4)} ${symbol}`;
  }
  const floor = `at least ${formatUnits(minOut, usdgDecimals, 2, 2)} USDG`;
  if (leg.kind === KIND_TRAILING_STOP) {
    if (feedPrice === undefined) return `Trailing stop ${formatBps(leg.trailBps)}: fires ${formatBps(leg.trailBps)} below the highest price after you place it`;
    return `Trailing stop ${formatBps(leg.trailBps)}: fills near $${formatPrice(legTriggerNow(leg, feedPrice))} if the price falls from here, ${floor}. Every new high moves it up`;
  }
  const what = leg.kind === KIND_STOP_LOSS ? "Stop" : "Take-profit";
  return `${what} filled at $${formatPrice(leg.triggerPrice)}: ${floor}`;
}

/** The price a leg fires at today. A trailing stop fires its trail below the current price until a new high. */
export function legTriggerNow(leg: OrderParams, feedPrice: bigint | undefined): bigint {
  if (leg.kind !== KIND_TRAILING_STOP) return leg.triggerPrice;
  return feedPrice === undefined ? 0n : trailTriggerPrice(leg.trailBps, feedPrice);
}

/** Order type name for lists. */
export function kindLabel(kind: number): string {
  if (kind === KIND_BUY_LIMIT) return "Buy on dip";
  if (kind === KIND_BUY_STOP) return "Buy on breakout";
  return kind === KIND_STOP_LOSS ? "Stop-loss" : kind === KIND_TAKE_PROFIT ? "Take-profit" : kind === KIND_TRAILING_STOP ? "Trailing stop" : "Unknown";
}

/** One leg in a few words, for example "Stop $380.00" or "Trailing stop 5% from peak $420.00". */
export function legText(kind: number, triggerPrice: bigint, trailBps = 0, peakPrice?: bigint): string {
  if (kind === KIND_TRAILING_STOP) {
    return `Trailing stop ${formatBps(trailBps)}${peakPrice !== undefined && peakPrice > 0n ? ` from peak $${formatPrice(peakPrice)}` : ""}`;
  }
  if (kind === KIND_BUY_LIMIT) return `Buy at or below $${formatPrice(triggerPrice)}`;
  if (kind === KIND_BUY_STOP) return `Buy at or above $${formatPrice(triggerPrice)}`;
  return `${kind === KIND_STOP_LOSS ? "Stop" : "Take-profit"} $${formatPrice(triggerPrice)}`;
}
