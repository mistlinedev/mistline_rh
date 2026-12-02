import { KIND_TRAILING_STOP, trailMet, triggerMet, type OrderParams } from "@veilstop/shared";
import type { Address, Hex } from "viem";

import type { PeakState } from "./feed-history.ts";

/** A decrypted leg. Lives in memory only and is never logged or served. */
export interface LegSecret {
  commitment: Hex;
  params: OrderParams;
  salt: Hex;
}

/** An open escrow order plus whatever legs the agent could decrypt. */
export interface TrackedOrder {
  id: bigint;
  owner: Address;
  /** True when the order escrows USDG and its legs are buy kinds. */
  buy: boolean;
  token: Address;
  /** Stock Token amount for a sell order, USDG amount for a buy order. */
  amount: bigint;
  expiry: bigint;
  /** Block time of creation. Anchors the peak of a trailing stop leg after a feed change. */
  createdAt: bigint;
  /** The market's slippage limit at creation. The escrow refuses a leg above it for the order's life. */
  maxSlippageBps: number;
  /** Feed and its latest round at creation. On that feed every round from startRound on can be a peak. */
  startFeed: Address;
  startRound: bigint;
  commitmentA: Hex;
  commitmentB: Hex;
  legs: LegSecret[];
}

/** The escrow's marketStatus view. */
export interface MarketView {
  enabled: boolean;
  feedOk: boolean;
  fresh: boolean;
  oraclePaused: boolean;
  withinBand: boolean;
  feedPrice: bigint;
}

export type WaitReason =
  | "expired"
  | "no-keys"
  | "no-market"
  | "market-disabled"
  | "feed-bad"
  | "stale"
  | "oracle-paused"
  | "not-triggered"
  | "history-loading"
  | "session-closed"
  | "out-of-band";

export type Decision = { action: "execute"; leg: LegSecret; peakRoundId?: bigint } | { action: "wait"; reason: WaitReason };

/**
 * Decides whether one order should be executed now. Mirrors the escrow's own checks, so a
 * transaction is only sent when it would pass, and adds the session rule, which the escrow
 * does not have. Trigger first, then session and band, so a crossed order that has to wait is
 * reported as such.
 */
export function decide(
  order: TrackedOrder,
  market: MarketView | undefined,
  nowSec: bigint,
  sessionOpen: boolean,
  peak: PeakState = "loading",
): Decision {
  if (nowSec > order.expiry) return { action: "wait", reason: "expired" };
  if (order.legs.length === 0) return { action: "wait", reason: "no-keys" };
  if (!market) return { action: "wait", reason: "no-market" };
  if (!market.enabled) return { action: "wait", reason: "market-disabled" };
  if (!market.feedOk) return { action: "wait", reason: "feed-bad" };
  if (!market.fresh) return { action: "wait", reason: "stale" };
  if (market.oraclePaused) return { action: "wait", reason: "oracle-paused" };
  let chosen: { leg: LegSecret; peakRoundId?: bigint } | undefined;
  let loading = false;
  for (const leg of order.legs) {
    if (leg.params.kind === KIND_TRAILING_STOP) {
      if (peak === "loading") loading = true;
      else if (peak !== null && trailMet(leg.params.trailBps, market.feedPrice, peak.price)) chosen = { leg, peakRoundId: peak.roundId };
    } else if (triggerMet(leg.params, market.feedPrice)) {
      chosen = { leg };
    }
    if (chosen) break;
  }
  if (!chosen) return { action: "wait", reason: loading ? "history-loading" : "not-triggered" };
  if (!sessionOpen) return { action: "wait", reason: "session-closed" };
  if (!market.withinBand) return { action: "wait", reason: "out-of-band" };
  return { action: "execute", ...chosen };
}
