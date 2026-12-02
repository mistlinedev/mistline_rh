// The private copilot's rules in one pure module: the system prompt, the strict parser for the
// proposals the model returns, and the mapping from a proposal to an order ticket. A proposal only
// fills the ticket. The ticket's own checks and the user's signature still decide every order.
import { checkTicket, isBuyTicket, type MarketFacts, type TicketCheck, type TicketInput, type TicketKind } from "./ticket.ts";
import { formatPrice, formatUnits } from "./units.ts";

export const COPILOT_MODEL = "z-ai/glm-5.3-flash";
export const EXPIRY_DAYS = [1, 7, 30, 90] as const;
const KINDS: readonly TicketKind[] = ["stop", "tp", "trail", "bracket", "dip", "breakout"];
const PROPOSAL_KEYS = new Set(["kind", "amount", "stop", "takeProfit", "trail", "entry", "slippageBps", "expiryDays", "why"]);
const MAX_PROPOSALS = 3;

export interface Proposal {
  kind: TicketKind;
  /** Token amount to sell, USDG amount to spend on a dip or breakout buy, or "all" for the whole balance. */
  amount: string;
  stop: string;
  takeProfit: string;
  /** Trail in percent. */
  trail: string;
  /** Buy trigger in USD for dip and breakout drafts. */
  entry: string;
  slippageBps: number;
  expiryDays: (typeof EXPIRY_DAYS)[number];
  why: string;
}

export interface CopilotContext {
  symbol: string;
  feedPrice?: bigint;
  balance?: bigint;
  tokenDecimals: number;
  /** Wallet balance of USDG, which buy orders spend. */
  usdgBalance?: bigint;
  usdgDecimals?: number;
  maxSlippageBps: number;
  /** Shakeout history lines from `summaryLines` in shakeout.ts, when the price history loaded. */
  history?: readonly string[];
  /** Earnings lines from `earningsLines` in earnings.ts, when the dates loaded. */
  earnings?: readonly string[];
}

export function systemPrompt(ctx: CopilotContext): string {
  const price = ctx.feedPrice !== undefined ? `$${formatPrice(ctx.feedPrice)}` : "unknown (the feed is stale or loading)";
  const balance = ctx.balance !== undefined ? `${formatUnits(ctx.balance, ctx.tokenDecimals, 6)} ${ctx.symbol}` : "unknown (wallet not connected)";
  const usdg = ctx.usdgBalance !== undefined ? `${formatUnits(ctx.usdgBalance, ctx.usdgDecimals ?? 6, 2)} USDG` : "unknown (wallet not connected)";
  return [
    `You are the Mistline copilot. Mistline places hidden orders on ${ctx.symbol}, a Robinhood Chain Stock Token: the levels stay encrypted until the order fills.`,
    `Facts: current Chainlink price ${price}. User balance ${balance} and ${usdg}. Slippage: use 100 basis points unless the user names another value, and never more than the escrow's limit of ${ctx.maxSlippageBps}. Expiry options: 1, 7, 30 or 90 days.`,
    `Your only job is to turn the user's own rules into orders. Sell orders lock ${ctx.symbol} and sell it into USDG: stop-loss (sell if the price falls to a level), take-profit (sell if it rises to a level), trailing stop (sell if it falls a percentage from its highest price after the order) or bracket (a stop and a take-profit on the same tokens). Buy orders lock USDG and buy ${ctx.symbol}: dip (buy if the price falls to a level) or breakout (buy if it rises to a level).`,
    "Rules: never tell the user to buy, sell, hold or what a stock will do, and never give investment advice. If the user has not said a level, a percentage or an amount, ask one short question instead of guessing. The user signs every order themselves. You only draft orders: never say an order is placed, set, locked or active. Stops and dip levels must be below the current price, take-profits and breakout levels above it. For a sell order the amount is in the stock token, for a buy order it is the USDG to spend. Prices have at most 2 decimals, trails are 0.1 to 50 percent.",
    ...(ctx.history && ctx.history.length > 0
      ? [
          ...ctx.history,
          "You may quote these shakeout numbers when the user asks how often a stop or trail distance was hit. Never say which distance to choose and never call a distance safe. Say that past swings do not predict future ones, and that the numbers come from 24/7 perp prices and are an upper bound for the Chainlink feed.",
        ]
      : []),
    ...(ctx.earnings ?? []),
    'Answer in at most three short sentences in the user\'s language, without dashes between clauses. Then, only if you have a complete order, add one fenced ```json block shaped exactly like {"proposals":[{"kind":"stop|tp|trail|bracket|dip|breakout","amount":"<token amount for a sell, USDG amount for a buy, or all>","stop":"<price or empty>","takeProfit":"<price or empty>","trail":"<percent or empty>","entry":"<buy price for dip or breakout, else empty>","slippageBps":100,"expiryDays":7,"why":"<under 120 characters>"}]} with at most 3 proposals and no other keys.',
  ].join("\n");
}

export interface ParsedReply {
  /** The text with the JSON block removed. */
  message: string;
  proposals: Proposal[];
  /** Proposals that did not match the schema and were left out. */
  dropped: number;
}

const str = (v: unknown, max = 32) => (typeof v === "string" && v.length <= max ? v.trim() : undefined);

function toProposal(raw: unknown): Proposal | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => !PROPOSAL_KEYS.has(k))) return undefined;
  const kind = o.kind as TicketKind;
  if (!KINDS.includes(kind)) return undefined;
  const amount = str(o.amount);
  const stop = str(o.stop ?? "") ?? undefined;
  const takeProfit = str(o.takeProfit ?? "") ?? undefined;
  const trail = str(o.trail ?? "") ?? undefined;
  const entry = str(o.entry ?? "") ?? undefined;
  const why = str(o.why ?? "", 200);
  const slippageBps = o.slippageBps ?? 100;
  const expiryDays = o.expiryDays ?? 7;
  if (!amount || stop === undefined || takeProfit === undefined || trail === undefined || entry === undefined || why === undefined) return undefined;
  if (typeof slippageBps !== "number" || !Number.isInteger(slippageBps)) return undefined;
  if (!EXPIRY_DAYS.includes(expiryDays as (typeof EXPIRY_DAYS)[number])) return undefined;
  return { kind, amount, stop, takeProfit, trail: trail.replace(/%$/, ""), entry: entry.replace(/^\$/, ""), slippageBps, expiryDays: expiryDays as Proposal["expiryDays"], why };
}

/** Splits a model reply into its text and the proposals of its last ```json block. Never throws. */
export function parseReply(text: string): ParsedReply {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  // The site never shows the em dash, so clause dashes from the model become commas.
  const message = text.replace(/```json\s*[\s\S]*?```/g, "").replace(/\s*\u2014\s*/g, ", ").trim();
  if (blocks.length === 0) return { message, proposals: [], dropped: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(blocks[blocks.length - 1][1]);
  } catch {
    return { message, proposals: [], dropped: 1 };
  }
  const list = (parsed as { proposals?: unknown })?.proposals;
  if (!Array.isArray(list)) return { message, proposals: [], dropped: 1 };
  const proposals: Proposal[] = [];
  let dropped = 0;
  for (const raw of list.slice(0, MAX_PROPOSALS)) {
    const p = toProposal(raw);
    if (p) proposals.push(p);
    else dropped++;
  }
  return { message, proposals, dropped: dropped + Math.max(0, list.length - MAX_PROPOSALS) };
}

/**
 * The ticket a proposal fills. "all" becomes the wallet balance as a plain decimal: the Stock Token
 * for a sell, USDG for a buy. Fields the kind does not use stay empty, so a stray value never
 * reaches the ticket.
 */
export function proposalToTicket(p: Proposal, market: Pick<MarketFacts, "balance" | "tokenDecimals" | "usdgBalance" | "usdgDecimals">): TicketInput {
  const buy = isBuyTicket(p.kind);
  const held = buy ? market.usdgBalance : market.balance;
  const decimals = buy ? market.usdgDecimals : market.tokenDecimals;
  const amount = p.amount.toLowerCase() === "all" && held !== undefined ? formatUnits(held, decimals, decimals).replace(/,/g, "") : p.amount;
  const uses = (k: TicketKind[]) => k.includes(p.kind);
  return {
    kind: p.kind,
    amount,
    stop: uses(["stop", "bracket"]) ? p.stop : "",
    takeProfit: uses(["tp", "bracket"]) ? p.takeProfit : "",
    trail: uses(["trail"]) ? p.trail : "",
    entry: buy ? p.entry : "",
    slippageBps: p.slippageBps,
  };
}

/** Runs a proposal through the same checks as a hand-made ticket. */
export function checkProposal(p: Proposal, market: MarketFacts): { ticket: TicketInput; check: TicketCheck } {
  const ticket = proposalToTicket(p, market);
  const held = isBuyTicket(p.kind) ? market.usdgBalance : market.balance;
  if (p.amount.toLowerCase() === "all" && held === undefined) {
    return { ticket, check: { errors: ["Connect a wallet so this draft can use your whole balance"], warnings: [], legs: [], minOuts: [] } };
  }
  return { ticket, check: checkTicket(ticket, market) };
}
