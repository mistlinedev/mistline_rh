// One order's status in plain words, from the escrow's state, chain time and the market gates.
// The order follows the escrow: a filled or cancelled order is final, an expired one can only be
// cancelled, and an open one waits on the same gates execute() checks.
import { KIND_BUY_LIMIT, KIND_BUY_STOP, KIND_STOP_LOSS, KIND_TAKE_PROFIT, KIND_TRAILING_STOP } from "@veilstop/shared";

export const STATUS_NONE = 0;
export const STATUS_OPEN = 1;
export const STATUS_EXECUTED = 2;
export const STATUS_CANCELLED = 3;

export interface MarketGates {
  enabled: boolean;
  feedOk: boolean;
  fresh: boolean;
  oraclePaused: boolean;
  withinBand: boolean;
}

export type Tone = "live" | "wait" | "done" | "muted" | "warn";

export interface StatusView {
  label: string;
  tone: Tone;
  detail: string;
  canCancel: boolean;
}

/** The part of a get_agents entry that says whether the contract would still accept the agent. */
export interface AgentListing {
  valid_until_ms: string | number;
  /** "Valid", or { "Invalid": [reasons] } (near-agent-contract/src/views.rs). */
  validity?: unknown;
}

/**
 * Whether any listed agent is Valid with an attestation that has not run out, undefined while the
 * list has not loaded. A Valid entry still does not prove the agent runs: the contract checks an
 * agent only when that agent calls it (audit F-05), so lib/liveness.ts adds the agent's own last tick.
 */
export function agentOnline(agents: readonly AgentListing[] | undefined, nowMs: number): boolean | undefined {
  if (!agents) return undefined;
  return agents.some((a) => a.validity === "Valid" && Number(a.valid_until_ms) > nowMs);
}

/**
 * An open order past every gate is only watched while an attested agent runs, so its wording follows
 * the agent (lib/liveness.ts): undefined means it is still being checked, "stalled" means the agent
 * answers but its trigger loop stopped ticking.
 */
function openView(agentOnline?: boolean | "stalled"): StatusView {
  if (agentOnline === false) return { label: "Open", tone: "wait", detail: "The agent is offline, so the order waits in escrow", canCancel: true };
  if (agentOnline === "stalled") return { label: "Open", tone: "wait", detail: "The agent has stalled, so the order waits in escrow", canCancel: true };
  if (agentOnline === undefined) return { label: "Open", tone: "live", detail: "In escrow, checking the agent", canCancel: true };
  return { label: "Open", tone: "live", detail: "Watching the trigger", canCancel: true };
}

/** One leg as this browser saved it: its kind and the slippage it was sealed with. */
export interface SavedLeg {
  kind: number;
  slippageBps: number;
}

const LEG_NAMES: Record<number, string> = {
  [KIND_STOP_LOSS]: "stop-loss",
  [KIND_TAKE_PROFIT]: "take-profit",
  [KIND_TRAILING_STOP]: "trailing stop",
  [KIND_BUY_LIMIT]: "dip buy",
  [KIND_BUY_STOP]: "breakout buy",
};

/** An open order with a leg the escrow will never fill. `neverFills` when that holds for every leg. */
export interface SlippageProblem {
  message: string;
  neverFills: boolean;
}

/**
 * Set when an open order has a leg that can never fill (audit V6-12): the escrow stored the market's
 * slippage limit with the order when it was created and refuses any leg sealed with more slippage
 * for the order's whole life. `legs` holds one entry per commitment, undefined when this browser has
 * no record of that leg. Null when every known leg is within the stored limit.
 */
export function slippageLimitProblem(legs: readonly (SavedLeg | undefined)[], storedLimitBps: number | undefined, unit: string): SlippageProblem | null {
  if (storedLimitBps === undefined) return null;
  const blocked = legs.filter((leg): leg is SavedLeg => leg !== undefined && leg.slippageBps > storedLimitBps);
  if (blocked.length === 0) return null;
  const picked = Math.max(...blocked.map((leg) => leg.slippageBps));
  const limit = `${storedLimitBps / 100}%`;
  if (blocked.length === legs.length) {
    return {
      message: `This order can never fill. It was sealed with ${picked / 100}% slippage, but the escrow stored a ${limit} limit for it when it was created and refuses anything above that for the order's whole life. Cancel it to get your ${unit} back and place it again with ${limit} or less.`,
      neverFills: true,
    };
  }
  const names = blocked.map((leg) => LEG_NAMES[leg.kind] ?? "one").join(" and ");
  const other = legs.some((leg) => leg === undefined)
    ? "This browser has no record of the other leg, and the ticket seals both legs with the same slippage, so cancel the order and place it again."
    : "The other leg still works. Cancel and place the order again to have both.";
  return { message: `The ${names} leg of this order can never fill. It was sealed with ${picked / 100}% slippage, above the ${limit} limit the escrow stored for this order. ${other}`, neverFills: false };
}

/**
 * The slippage limit problem of a listed order, only while the order is open and not expired. An
 * expired order shows Expired with its cancel hint instead, the stored limit no longer matters.
 */
export function openSlippageProblem(status: number, expiry: bigint, chainNow: bigint, legs: readonly (SavedLeg | undefined)[], storedLimitBps: number | undefined, unit: string): SlippageProblem | null {
  if (status !== STATUS_OPEN || chainNow > expiry) return null;
  return slippageLimitProblem(legs, storedLimitBps, unit);
}

export function orderStatus(status: number, expiry: bigint, chainNow: bigint, market?: MarketGates, agentOnline?: boolean | "stalled", buy = false): StatusView {
  if (status === STATUS_EXECUTED) {
    const detail = buy ? "Bought by the agent, the tokens went to your wallet" : "Sold by the agent, the USDG went to your wallet";
    return { label: "Executed", tone: "done", detail, canCancel: false };
  }
  if (status === STATUS_CANCELLED) return { label: "Cancelled", tone: "muted", detail: "Tokens returned to your wallet", canCancel: false };
  if (status !== STATUS_OPEN) return { label: "Unknown", tone: "muted", detail: "No such order on this escrow", canCancel: false };
  if (chainNow > expiry) return { label: "Expired", tone: "warn", detail: "No longer watched. Cancel to get your tokens back", canCancel: true };
  if (!market) return openView(agentOnline);
  if (!market.enabled) return { label: "Market off", tone: "warn", detail: "The market is disabled, cancel to get your tokens back", canCancel: true };
  if (market.oraclePaused) return { label: "Queued", tone: "wait", detail: "The token's oracle is paused, the order waits", canCancel: true };
  if (!market.feedOk || !market.fresh) {
    return { label: "Queued", tone: "wait", detail: "Waiting for a fresh price, usually the next US market session", canCancel: true };
  }
  if (!market.withinBand) return { label: "Queued", tone: "wait", detail: "The pool price is too far from the feed, the order waits", canCancel: true };
  return openView(agentOnline);
}
