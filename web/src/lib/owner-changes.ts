// Owner changes the escrow makes wait (escrow v6): a new agent address, or a new feed, pool or checks
// for a market that already exists. Pure helpers, the chain reads live in escrow.ts.
import type { Address } from "viem";

/** A queued market change, as getPendingMarket returns it. */
export interface MarketChangeInput {
  feed: Address;
  pool: Address;
  maxStaleness: number;
  maxDeviationBps: number;
  maxSlippageBps: number;
  checkOraclePaused: boolean;
}

export interface QueuedMarketChange {
  symbol: string;
  token: Address;
  input: MarketChangeInput;
  readyAt: bigint;
}

export interface OwnerChanges {
  /** Seconds a queued change waits before the owner can apply it. Fixed at deploy. */
  changeDelay: bigint;
  /** Seconds after readyAt during which a change can still be applied. */
  gracePeriod: bigint;
  agent?: { agent: Address; readyAt: bigint };
  markets: QueuedMarketChange[];
}

export type ChangeState = "waiting" | "ready" | "lapsed";

/** Same rule as the escrow's _checkReady: ready from readyAt, lapsed once gracePeriod has passed after it. */
export function changeState(readyAt: bigint, nowSec: bigint, gracePeriod: bigint): ChangeState {
  if (nowSec < readyAt) return "waiting";
  return nowSec > readyAt + gracePeriod ? "lapsed" : "ready";
}

/** A delay in the largest whole unit that fits, for example "10 minutes", "48 hours" or "30 days". */
export function formatDelay(seconds: bigint): string {
  const s = Number(seconds);
  if (s === 0) return "none";
  const units: Array<[number, string]> = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  for (const [size, name] of units) {
    // Hours read better than days up to two days, so 48 hours stays 48 hours.
    if (name === "day" && s <= 2 * 86_400) continue;
    if (s % size === 0) {
      const n = s / size;
      return `${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return `${s} seconds`;
}
