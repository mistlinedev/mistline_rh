// One order's status in plain words, from the escrow's state, chain time and the market gates.
// The order follows the escrow: a filled or cancelled order is final, an expired one can only be
// cancelled, and an open one waits on the same gates execute() checks.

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
 * agent only when that agent calls it (audit F-05), so this is the most the browser can tell today.
 */
export function agentOnline(agents: readonly AgentListing[] | undefined, nowMs: number): boolean | undefined {
  if (!agents) return undefined;
  return agents.some((a) => a.validity === "Valid" && Number(a.valid_until_ms) > nowMs);
}

/**
 * An open order past every gate is only watched while an attested agent is registered, so its
 * wording follows the agent: undefined means the agent list has not loaded yet.
 */
function openView(agentOnline?: boolean): StatusView {
  if (agentOnline === false) return { label: "Open", tone: "wait", detail: "The agent is offline, so the order waits in escrow", canCancel: true };
  if (agentOnline === undefined) return { label: "Open", tone: "live", detail: "In escrow, checking the agent", canCancel: true };
  return { label: "Open", tone: "live", detail: "Watching the trigger", canCancel: true };
}

export function orderStatus(status: number, expiry: bigint, chainNow: bigint, market?: MarketGates, agentOnline?: boolean, buy = false): StatusView {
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
