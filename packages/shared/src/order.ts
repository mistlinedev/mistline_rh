import { bytesToHex, encodeAbiParameters, isAddress, isHex, keccak256, toBytes, type Address, type Hex } from "viem";

/** Sells when the Chainlink price is at or below the trigger. */
export const KIND_STOP_LOSS = 0;
/** Sells when the Chainlink price is at or above the trigger. */
export const KIND_TAKE_PROFIT = 1;
/** Sells when the Chainlink price falls trailBps or more below its highest round since the order was created. */
export const KIND_TRAILING_STOP = 2;
/** Buy order: buys when the Chainlink price is at or below the trigger (a hidden limit buy). */
export const KIND_BUY_LIMIT = 3;
/** Buy order: buys when the Chainlink price is at or above the trigger (a hidden buy stop). */
export const KIND_BUY_STOP = 4;
export type SellKind = typeof KIND_STOP_LOSS | typeof KIND_TAKE_PROFIT | typeof KIND_TRAILING_STOP;
export type BuyKind = typeof KIND_BUY_LIMIT | typeof KIND_BUY_STOP;
export type OrderKind = SellKind | BuyKind;

/** True for the kinds that belong on a buy order (USDG escrowed), false for sell kinds. */
export function isBuyKind(kind: number): kind is BuyKind {
  return kind === KIND_BUY_LIMIT || kind === KIND_BUY_STOP;
}

/** True when `kind` is valid on an order of this side, mirroring VeilstopEscrow._checkSide. */
export function kindFitsSide(kind: number, buy: boolean): boolean {
  if (buy) return isBuyKind(kind);
  return kind === KIND_STOP_LOSS || kind === KIND_TAKE_PROFIT || kind === KIND_TRAILING_STOP;
}

export const BPS = 10_000;
/** 10 ** (18 token decimals + 8 feed decimals - 6 USDG decimals). Same for every Stock Token market. */
export const STOCK_PRICE_SCALE = 10n ** 20n;

/** Must equal VeilstopEscrow.COMMITMENT_TAG. */
export const COMMITMENT_TAG: Hex = keccak256(toBytes("Veilstop.OrderCommitment.v2"));

/** The private part of one order leg. Mirrors VeilstopEscrow.OrderParams. */
export interface OrderParams {
  kind: OrderKind;
  /** Trigger in feed units (8 decimals), per token. Zero for a trailing stop. */
  triggerPrice: bigint;
  /** Largest accepted shortfall against the Chainlink value, in basis points. */
  slippageBps: number;
  /** Trailing distance below the peak in basis points, 1 to 9999. Zero for the other kinds. */
  trailBps: number;
}

/** The public fields a commitment binds. */
export interface CommitmentContext {
  chainId: number | bigint;
  escrow: Address;
  owner: Address;
  token: Address;
  amount: bigint;
  expiry: bigint;
}

/** Throws unless the params fit the Solidity types and the escrow's rules. */
export function validateParams(params: OrderParams): void {
  if (!kindFitsSide(params.kind, false) && !kindFitsSide(params.kind, true)) {
    throw new Error("invalid order kind");
  }
  if (params.kind === KIND_TRAILING_STOP) {
    if (params.triggerPrice !== 0n) throw new Error("a trailing stop has no triggerPrice");
    if (!Number.isInteger(params.trailBps) || params.trailBps < 1 || params.trailBps >= BPS) {
      throw new Error("trailBps must be an integer from 1 to 9999");
    }
  } else {
    if (typeof params.triggerPrice !== "bigint" || params.triggerPrice <= 0n || params.triggerPrice >= 2n ** 256n) {
      throw new Error("triggerPrice must be a positive uint256");
    }
    if (params.trailBps !== 0) throw new Error("trailBps must be 0 unless the order is a trailing stop");
  }
  if (!Number.isInteger(params.slippageBps) || params.slippageBps < 0 || params.slippageBps >= BPS) {
    throw new Error("slippageBps must be an integer from 0 to 9999");
  }
}

/** Throws unless the context fields fit the Solidity types. */
export function validateContext(ctx: CommitmentContext): void {
  for (const key of ["escrow", "owner", "token"] as const) {
    if (!isAddress(ctx[key])) throw new Error(`${key} is not an address or has a bad checksum`);
  }
  if (ctx.amount <= 0n || ctx.amount >= 2n ** 256n) throw new Error("amount must be a positive uint256");
  if (ctx.expiry <= 0n || ctx.expiry >= 2n ** 64n) throw new Error("expiry must fit uint64");
}

/** Throws unless the salt is 32 bytes of hex. */
export function validateSalt(salt: Hex): void {
  if (!isHex(salt, { strict: true }) || salt.length !== 66) throw new Error("salt must be 32 bytes of hex");
}

/**
 * Commitment for one leg, identical to VeilstopEscrow.computeCommitment.
 * Binds the domain tag, chain, escrow, owner, token, amount and expiry next to the params and salt.
 */
export function computeCommitment(ctx: CommitmentContext, params: OrderParams, salt: Hex): Hex {
  validateContext(ctx);
  validateParams(params);
  validateSalt(salt);
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint64" },
        { type: "uint8" },
        { type: "uint256" },
        { type: "uint16" },
        { type: "uint16" },
        { type: "bytes32" },
      ],
      [
        COMMITMENT_TAG,
        BigInt(ctx.chainId),
        ctx.escrow,
        ctx.owner,
        ctx.token,
        ctx.amount,
        ctx.expiry,
        params.kind,
        params.triggerPrice,
        params.slippageBps,
        params.trailBps,
        salt,
      ],
    ),
  );
}

/** 32 random bytes from the platform CSPRNG. A short or guessable salt lets anyone brute-force the trigger. */
export function randomSalt(): Hex {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Minimum USDG output, identical to VeilstopEscrow.minOutFor (rounded down). */
export function minOutFor(
  amount: bigint,
  feedPrice: bigint,
  slippageBps: number,
  priceScale: bigint = STOCK_PRICE_SCALE,
): bigint {
  return (amount * feedPrice * BigInt(BPS - slippageBps)) / (priceScale * BigInt(BPS));
}

/** Minimum stock token output for spending `usdgAmount`, identical to VeilstopEscrow.minOutForBuy (rounded down). */
export function minOutForBuy(
  usdgAmount: bigint,
  feedPrice: bigint,
  slippageBps: number,
  priceScale: bigint = STOCK_PRICE_SCALE,
): bigint {
  return (usdgAmount * priceScale * BigInt(BPS - slippageBps)) / (feedPrice * BigInt(BPS));
}

/**
 * True when a stop-loss, take-profit or buy trigger holds on `feedPrice`, with the escrow's inclusive
 * boundaries. Always false for a trailing stop, which needs a peak (see trailMet).
 */
export function triggerMet(params: OrderParams, feedPrice: bigint): boolean {
  if (params.kind === KIND_STOP_LOSS || params.kind === KIND_BUY_LIMIT) return feedPrice <= params.triggerPrice;
  if (params.kind === KIND_TAKE_PROFIT || params.kind === KIND_BUY_STOP) return feedPrice >= params.triggerPrice;
  return false;
}

/** True when `feedPrice` sits trailBps or more below `peakPrice`, identical to VeilstopEscrow._checkTrail. */
export function trailMet(trailBps: number, feedPrice: bigint, peakPrice: bigint): boolean {
  return feedPrice * BigInt(BPS) <= peakPrice * BigInt(BPS - trailBps);
}

/** Highest price at which a trailing stop with `trailBps` fires for a given peak (rounded down). */
export function trailTriggerPrice(trailBps: number, peakPrice: bigint): bigint {
  return (peakPrice * BigInt(BPS - trailBps)) / BigInt(BPS);
}
