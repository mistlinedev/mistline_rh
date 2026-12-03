// Exact-input quotes against a Uniswap v3 pool, computed in the browser from the pool's own state:
// slot0, the active liquidity and the initialized ticks of a few bitmap words around the price. The
// math is Uniswap's TickMath, SqrtPriceMath and SwapMath in bigint, so a quote equals what QuoterV2
// returns for the same state (the testnet pools have no quoter deployed). Pure, so it is tested
// without a chain. The ticket uses it to warn when an order is large against the pool.

export const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const MAX_UINT256 = (1n << 256n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
const MIN_SQRT_RATIO = 4295128739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

/** What a quote needs from the chain. `words` are the tickBitmap words that were read, by word position. */
export interface PoolBook {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Fee in hundredths of a basis point, 3000 for 0.3 percent. */
  fee: number;
  tickSpacing: number;
  words: Map<number, bigint>;
  /** liquidityNet of every initialized tick inside the words that were read. */
  liquidityNet: Map<number, bigint>;
}

export interface Quote {
  amountOut: bigint;
  /** Input actually used. Less than asked when the walk left the words that were read or ran out of price range. */
  amountIn: bigint;
  /** True when the whole input was used inside the ticks that were read. */
  complete: boolean;
}

const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivUp = (a: bigint, b: bigint, d: bigint) => {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
};
const divUp = (a: bigint, b: bigint) => a / b + (a % b === 0n ? 0n : 1n);

const TICK_FACTORS: Array<[number, bigint]> = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

/** TickMath.getSqrtRatioAtTick. */
export function sqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick ${tick} out of range`);
  const abs = Math.abs(tick);
  let ratio = abs & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : Q128;
  for (const [bit, factor] of TICK_FACTORS) if (abs & bit) ratio = (ratio * factor) >> 128n;
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

function amount0Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  const n1 = liquidity << 96n;
  const n2 = b - a;
  return roundUp ? divUp(mulDivUp(n1, n2, b), a) : mulDiv(n1, n2, b) / a;
}

function amount1Delta(a: bigint, b: bigint, liquidity: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  return roundUp ? mulDivUp(liquidity, b - a, Q96) : mulDiv(liquidity, b - a, Q96);
}

/** SqrtPriceMath.getNextSqrtPriceFromInput. */
function nextSqrtPriceFromInput(sqrtP: bigint, liquidity: bigint, amountIn: bigint, zeroForOne: boolean): bigint {
  if (zeroForOne) {
    if (amountIn === 0n) return sqrtP;
    const n1 = liquidity << 96n;
    const product = amountIn * sqrtP;
    // The contract takes the precise path only when the product fits in 256 bits.
    if (product <= MAX_UINT256) return mulDivUp(n1, sqrtP, n1 + product);
    return divUp(n1, n1 / sqrtP + amountIn);
  }
  const quotient = amountIn <= (1n << 160n) - 1n ? (amountIn << 96n) / liquidity : mulDiv(amountIn, Q96, liquidity);
  return sqrtP + quotient;
}

/** SwapMath.computeSwapStep for an exact input. */
function swapStep(sqrtP: bigint, target: bigint, liquidity: bigint, remaining: bigint, fee: number) {
  const zeroForOne = sqrtP >= target;
  const pips = BigInt(fee);
  const lessFee = mulDiv(remaining, 1_000_000n - pips, 1_000_000n);
  let amountIn = zeroForOne ? amount0Delta(target, sqrtP, liquidity, true) : amount1Delta(sqrtP, target, liquidity, true);
  const next = lessFee >= amountIn ? target : nextSqrtPriceFromInput(sqrtP, liquidity, lessFee, zeroForOne);
  const max = next === target;
  let amountOut: bigint;
  if (zeroForOne) {
    if (!max) amountIn = amount0Delta(next, sqrtP, liquidity, true);
    amountOut = amount1Delta(next, sqrtP, liquidity, false);
  } else {
    if (!max) amountIn = amount1Delta(sqrtP, next, liquidity, true);
    amountOut = amount0Delta(sqrtP, next, liquidity, false);
  }
  const feeAmount = !max ? remaining - amountIn : mulDivUp(amountIn, pips, 1_000_000n - pips);
  return { next, amountIn, amountOut, feeAmount };
}

const msb = (x: bigint) => x.toString(2).length - 1;
const lsb = (x: bigint) => msb(x & -x);

/** Bitmap word position of a compressed tick, rounded toward negative infinity like int24 >> 8. */
export const wordOf = (compressed: number) => Math.floor(compressed / 256);

/**
 * TickBitmap.nextInitializedTickWithinOneWord on the words that were read, undefined when the word
 * it needs was not read.
 */
function nextTick(book: PoolBook, tick: number, lte: boolean): { next: number; initialized: boolean } | undefined {
  const spacing = book.tickSpacing;
  const compressed = Math.floor(tick / spacing);
  if (lte) {
    const word = book.words.get(wordOf(compressed));
    if (word === undefined) return undefined;
    const bit = compressed - wordOf(compressed) * 256;
    const masked = word & ((1n << BigInt(bit)) - 1n + (1n << BigInt(bit)));
    if (masked !== 0n) return { next: (compressed - (bit - msb(masked))) * spacing, initialized: true };
    return { next: (compressed - bit) * spacing, initialized: false };
  }
  const c = compressed + 1;
  const word = book.words.get(wordOf(c));
  if (word === undefined) return undefined;
  const bit = c - wordOf(c) * 256;
  const masked = word & (MAX_UINT256 ^ ((1n << BigInt(bit)) - 1n));
  if (masked !== 0n) return { next: (c + (lsb(masked) - bit)) * spacing, initialized: true };
  return { next: (c + (255 - bit)) * spacing, initialized: false };
}

/** UniswapV3Pool.swap with an exact input and no price limit, as QuoterV2.quoteExactInputSingle runs it. */
export function quoteExactIn(book: PoolBook, zeroForOne: boolean, amountIn: bigint): Quote {
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  let remaining = amountIn;
  let out = 0n;
  let sqrtP = book.sqrtPriceX96;
  let tick = book.tick;
  let liquidity = book.liquidity;
  while (remaining > 0n && sqrtP !== limit) {
    const step = nextTick(book, tick, zeroForOne);
    if (!step) return { amountOut: out, amountIn: amountIn - remaining, complete: false };
    const next = Math.min(Math.max(step.next, MIN_TICK), MAX_TICK);
    const sqrtNext = sqrtRatioAtTick(next);
    const target = zeroForOne ? (sqrtNext < limit ? limit : sqrtNext) : sqrtNext > limit ? limit : sqrtNext;
    const s = swapStep(sqrtP, target, liquidity, remaining, book.fee);
    remaining -= s.amountIn + s.feeAmount;
    out += s.amountOut;
    sqrtP = s.next;
    if (sqrtP === sqrtNext) {
      if (step.initialized) {
        const net = book.liquidityNet.get(next) ?? 0n;
        liquidity = zeroForOne ? liquidity - net : liquidity + net;
      }
      tick = zeroForOne ? next - 1 : next;
    }
  }
  return { amountOut: out, amountIn: amountIn - remaining, complete: remaining === 0n };
}

/** Pool price in feed units (8 decimals), the formula of VeilstopEscrow._poolPrice with the market's priceScale. */
export function poolPriceOf(sqrtPriceX96: bigint, stockIsToken0: boolean, priceScale: bigint): bigint {
  const priceX128 = (sqrtPriceX96 * sqrtPriceX96) / (1n << 64n);
  if (stockIsToken0) return (priceX128 * priceScale) / Q128;
  return priceX128 === 0n ? 0n : (Q128 * priceScale) / priceX128;
}

export interface DepthCost {
  /** What the order gives up against the pool's own price now, fee included, in basis points. */
  costBps: number;
  /** False when the pool cannot take the whole amount within the ticks that were read. */
  fills: boolean;
}

/**
 * The cost of filling `amount` into the pool as it is now: Stock Token in for a sell, USDG in for a
 * buy, measured against the pool's mid price, so a pool that sits off the feed does not count, only
 * depth and fee.
 */
export function depthCost(book: PoolBook, stockIsToken0: boolean, priceScale: bigint, buy: boolean, amount: bigint): DepthCost | undefined {
  if (amount <= 0n || book.sqrtPriceX96 === 0n) return undefined;
  const price = poolPriceOf(book.sqrtPriceX96, stockIsToken0, priceScale);
  if (price === 0n) return undefined;
  const zeroForOne = buy ? !stockIsToken0 : stockIsToken0;
  const q = quoteExactIn(book, zeroForOne, amount);
  const mid = buy ? (amount * priceScale) / price : (amount * price) / priceScale;
  if (mid === 0n) return undefined;
  const cost = q.amountOut >= mid ? 0n : ((mid - q.amountOut) * 10_000n + mid - 1n) / mid;
  return { costBps: Number(cost), fills: q.complete };
}
