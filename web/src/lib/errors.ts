import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from "viem";

const SENTENCES: Record<string, string> = {
  MarketNotEnabled: "This market is not enabled on the escrow.",
  InvalidAmount: "The amount must be more than zero.",
  InvalidExpiry: "The expiry must be in the future and at most a year away.",
  InvalidCommitment: "The order commitment is empty or repeated.",
  SlippageTooHigh: "The slippage is above the market's limit.",
  NotOrderOwner: "Only the wallet that created this order can cancel it.",
  OrderNotOpen: "This order is no longer open.",
  EnforcedPause: "The escrow is paused. Cancelling still works.",
  ERC20InsufficientBalance: "Your token balance is too low for this amount.",
  ERC20InsufficientAllowance: "The escrow is not approved for this amount yet.",
  OrderTooLarge: "The amount is above the escrow's per-order limit for this market.",
  CapReached: "The escrow's open limit for this market is used up. Try a smaller amount or later.",
  InvalidKind: "This order type does not fit this side of the order.",
};

/** A plain sentence for a failed wallet or contract call. */
export function explain(error: unknown): string {
  if (error instanceof BaseError) {
    if (error.walk((e) => e instanceof UserRejectedRequestError || (e as { code?: number })?.code === 4001)) {
      return "You rejected the request in your wallet.";
    }
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      if (name && SENTENCES[name]) return SENTENCES[name];
      if (name) return `The escrow refused the call (${name}).`;
    }
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : String(error);
}
