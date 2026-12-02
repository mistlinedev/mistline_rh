// Uniswap v3 price helpers for an 18-decimal Stock Token against 6-decimal USDG with an
// 8-decimal feed. Exact bigint math where the chain compares values, floats only for sizing
// liquidity, where a small error just changes how much test money goes in.

export const Q96 = 2n ** 96n;
const Q192 = 2n ** 192n;
const SCALE = 10n ** 20n; // 10 ** (18 token + 8 feed - 6 USDG)

/** Integer square root, rounded down. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("negative");
  if (n < 2n) return n;
  // Newton's method from a start at or above the root, so it only ever steps down. A float
  // estimate can land below the root by up to 2^-53 of it, and stepping up one by one from
  // there takes about 10^17 steps for sqrtPriceX96 sized inputs.
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** sqrtPriceX96 for a feed price, same formula as the Foundry tests. */
export function sqrtPriceX96(feedPrice: bigint, stockIsToken0: boolean): bigint {
  if (feedPrice <= 0n) throw new Error("price must be positive");
  return isqrt(stockIsToken0 ? (feedPrice * Q192) / SCALE : (SCALE * Q192) / feedPrice);
}

/** Pool price in feed units, same formula as VeilstopEscrow._poolPrice. */
export function poolPrice(sqrtPrice: bigint, stockIsToken0: boolean): bigint {
  const priceX128 = (sqrtPrice * sqrtPrice) / 2n ** 64n;
  if (stockIsToken0) return (priceX128 * SCALE) / 2n ** 128n;
  if (priceX128 === 0n) return 0n;
  return (2n ** 128n * SCALE) / priceX128;
}

/** Absolute gap in basis points of the feed price, rounded up like the escrow. */
export function deviationBps(pool: bigint, feed: bigint): bigint {
  const gap = pool > feed ? pool - feed : feed - pool;
  return (gap * 10_000n + feed - 1n) / feed;
}

/** Largest multiple of `spacing` at or below `tick`. */
export function floorTick(tick: number, spacing: number): number {
  return Math.floor(tick / spacing) * spacing;
}

export interface Range {
  lower: number;
  upper: number;
}

/**
 * Testnet pool layout around the current tick: deep USDG-only liquidity where a falling stock
 * price goes (sells by the escrow) and thin stock-only liquidity where a rising price goes.
 */
export function layout(tick: number, spacing: number, width: number, stockIsToken0: boolean): { usdg: Range; stock: Range } {
  const floor = floorTick(tick, spacing);
  const below = { lower: floor - width, upper: floor };
  const above = { lower: floor + spacing, upper: floor + spacing + width };
  // With the stock as token0 a lower stock price is a lower tick, otherwise a higher tick.
  return stockIsToken0 ? { usdg: below, stock: above } : { usdg: above, stock: below };
}

const sqrtAtTick = (tick: number) => Math.sqrt(1.0001 ** tick);

/** Liquidity for a range that holds only token0 (current price below the range). */
export function liquidityForAmount0(amount0: bigint, range: Range): bigint {
  const a = sqrtAtTick(range.lower);
  const b = sqrtAtTick(range.upper);
  return BigInt(Math.floor((Number(amount0) * a * b) / (b - a) * 0.999));
}

/** Liquidity for a range that holds only token1 (current price above the range). */
export function liquidityForAmount1(amount1: bigint, range: Range): bigint {
  const a = sqrtAtTick(range.lower);
  const b = sqrtAtTick(range.upper);
  return BigInt(Math.floor((Number(amount1) / (b - a)) * 0.999));
}
