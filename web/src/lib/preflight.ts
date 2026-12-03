// Checks that run right before the wallet is asked for anything, against fresh chain reads.
// They mirror the escrow's own reverts in _create, so an order the escrow would refuse is stopped
// before the approve, not after it. Pure functions, so they are tested without a chain.
import { AbiDecodingDataSizeTooSmallError, BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, parseAbi } from "viem";

import type { MarketCaps } from "./escrow.ts";

export interface PreflightState {
  paused: boolean;
  enabled: boolean;
  /** Undefined only on an escrow that has no getCaps (before the caps upgrade). */
  caps?: MarketCaps;
  /** The market's slippage limit now. The escrow stores it with the order and refuses any leg above it for the order's life. */
  maxSlippageBps?: number;
}

/**
 * A sentence when the escrow would refuse this order, or would take it but never fill it, or null
 * when it can go ahead. `slippageBps` is the highest sealed slippage of the order's legs.
 */
export function preflightProblem(state: PreflightState, buy: boolean, amount: bigint, slippageBps?: number): string | null {
  if (state.paused) return "The escrow is paused, so it takes no new orders right now. Cancelling still works.";
  if (!state.enabled) return "This market is not enabled on the escrow.";
  if (amount <= 0n) return "The amount must be more than zero.";
  if (slippageBps !== undefined && state.maxSlippageBps !== undefined && slippageBps > state.maxSlippageBps) {
    return `This market's slippage limit is now ${state.maxSlippageBps / 100}%, below the ${slippageBps / 100}% you picked, so the order could never fill. Pick a lower slippage.`;
  }
  if (!state.caps) return null;
  const side = buy ? state.caps.buy : state.caps.sell;
  const open = buy ? state.caps.openBuy : state.caps.openSell;
  if (side.maxOpen === 0n) return `The escrow takes no ${buy ? "buy" : "sell"} orders on this market yet.`;
  if (amount > side.maxOrder) return "The amount is above the escrow's per-order limit for this market.";
  if (amount < side.minOrder) return "The amount is below the escrow's per-order minimum for this market.";
  if (open + amount > side.maxOpen) return "The escrow's open limit for this market is used up. Try a smaller amount or later.";
  return null;
}

/**
 * True when a failed read means the function does not exist on the contract (a revert with no
 * data, or an empty return), which is how an escrow from before the caps upgrade answers getCaps.
 * Network errors, timeouts and named reverts return false, so they are not mistaken for "no caps".
 */
export function isMissingFunction(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  if (error.walk((e) => e instanceof ContractFunctionZeroDataError)) return true;
  const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return false;
  // The Robinhood node answers a missing selector with raw "0x" and the generic reason
  // "execution reverted" (checked against the live v3 escrow), so only that reason is allowed.
  const genericReason = reverted.reason === undefined || reverted.reason === "execution reverted";
  return reverted.data === undefined && (reverted.raw === undefined || reverted.raw === "0x") && genericReason;
}

/**
 * getCaps as escrows from before minOrder (v4 and older with caps) return it: two fields per side.
 * The selector is the same, only the return is shorter.
 */
export const legacyCapsAbi = parseAbi([
  "struct SideCaps { uint128 maxOrder; uint128 maxOpen; }",
  "struct MarketCaps { SideCaps sell; SideCaps buy; uint256 openSell; uint256 openBuy; }",
  "function getCaps(address token) view returns (MarketCaps)",
]);

/**
 * True when getCaps answered, but with fewer bytes than the current shape (three fields per side)
 * needs, which is how an escrow from before minOrder answers. Reverts, network errors and an empty
 * return are not this case.
 */
export function isShortCapsResult(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  // viem does not export its cursor error, so it is matched by name.
  return Boolean(error.walk((e) => e instanceof AbiDecodingDataSizeTooSmallError || (e instanceof BaseError && e.name === "PositionOutOfBoundsError")));
}
