// The mainnet launch set for `npm run mainnet -- check|deploy|roles`. Every
// address here is read again on chain before it is used, and the deploy refuses on any mismatch:
// token symbol and decimals, feed description and decimals, pool tokens, order and fee, and the
// pool the Uniswap v3 factory returns for the pair and fee.
//
// Decided 2026-12-02: the 48 hour change delay, the TSLA caps and the
// minimums of 0.01 token and 5 USDG. Every other cap, the maxStaleness values and the band and
// slippage limits are PROPOSALS for the owner to confirm before launch day. Each one says so below.
import type { Address } from "viem";

/** Robinhood Chain mainnet. */
export const MAINNET_CHAIN_ID = 4663;
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const USDG_DECIMALS = 6;
export const UNISWAP_V3_FACTORY: Address = "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA";
export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

/** Decided: queued market and agent changes wait 48 hours on mainnet. */
export const CHANGE_DELAY_SECONDS = 48 * 3600;
/**
 * The deploy refuses a change delay below this on chain 4663 (review V6-11). The delay is the
 * notice users get to cancel before a new feed, pool or agent can fill their orders, and it is
 * immutable once the escrow is deployed.
 */
export const MIN_CHANGE_DELAY_SECONDS = 24 * 3600;
/** The escrow's MAX_CHANGE_DELAY. The constructor reverts above it. */
export const MAX_CHANGE_DELAY_SECONDS = 30 * 24 * 3600;

/** Every launch feed answers in 8 decimals and every Stock Token has 18. */
export const FEED_DECIMALS = 8;
export const TOKEN_DECIMALS = 18;

/**
 * PROPOSAL. Largest gap between the pool price and the feed price in which a fill may run. The
 * live pools sat within 0.5 percent of their feeds in the 2026-12-02 reads, the 0.3 percent fee
 * tier included. 3 percent leaves room for a pool that drifted while the feed was closed and still
 * refuses a fill when the feed is far off the market (a wrong or stuck feed), the case the band is
 * for. The user's own slippage bounds the price of every fill in any case.
 */
export const MAX_DEVIATION_BPS = 300;
/**
 * PROPOSAL. Largest slippage a user may pick, stored on each order at creation. The same 5 percent
 * as testnet, so the ticket behaves the same. The ticket default stays 1 percent.
 */
export const MAX_SLIPPAGE_BPS = 500;
/** Every Stock Token exposes oraclePaused() on mainnet, so the escrow checks it on every fill. */
export const CHECK_ORACLE_PAUSED = true;

export interface SideCapsSpec {
  /** Largest amount one order may escrow, in token units (sell) or USDG (buy). */
  maxOrder: string;
  /** Largest total the side's open orders may escrow. */
  maxOpen: string;
  /** Smallest amount one order may escrow. */
  minOrder: string;
}

export interface MainnetMarketSpec {
  symbol: string;
  token: Address;
  /** Chainlink proxy on Robinhood Chain mainnet. */
  feed: Address;
  /** The feed's description() as read on chain. The deploy refuses any other answer. */
  feedDescription: string;
  /** The deepest USDG Uniswap v3 pool. */
  pool: Address;
  fee: number;
  /** Token order read on chain on 2026-12-02. The deploy refuses a pool with another order. */
  stockIsToken0: boolean;
  /** Seconds a feed answer stays usable for a fill. See MAX_STALENESS_NOTE for the rule. */
  maxStaleness: number;
  /** Why this maxStaleness, from the round gaps read on 2026-12-02. */
  stalenessWhy: string;
  sell: SideCapsSpec;
  buy: SideCapsSpec;
  /** "decided" when the owner set the caps, "proposal" while they wait for a decision. */
  capsStatus: "decided" | "proposal";
  /** Feed price (USD) the sell caps were sized at. check prints how far the live price moved. */
  sizedAtPrice: number;
}

/**
 * PROPOSAL, the rule behind every maxStaleness below. maxStaleness is checked at a fill only, never
 * at order creation, and a fill normally follows the round that triggered it within seconds, so the
 * limit only decides whether a retry (pool out of band at the trigger round) may run on an old
 * answer. The feeds have a 0.5 percent deviation threshold and no heartbeat while the market is
 * closed, so a quiet weekday can leave a live feed unchanged for hours. Each value sits above the
 * largest weekday gap in the last 800 rounds (read 2026-12-02 14:02 UTC)
 * and below 24 hours, so a retry never prices on a close the
 * pool has been trading away from for a day or more: the holiday gap (24.4 to 24.8 hours on
 * 2026-11-26) and the weekend gaps (48 to 58 hours) block fills until the next round.
 */
export const MAX_STALENESS_NOTE = "above the largest weekday round gap, below the 24 hour holiday gap";

const BUY_CAPS: SideCapsSpec = { maxOrder: "1000", maxOpen: "10000", minOrder: "5" };

/**
 * The five launch markets (proposed 2026-12-02). Sell caps of the other
 * markets are PROPOSALS sized to about the dollar value of TSLA's at the feed price of 2026-12-02
 * 14:00 UTC (TSLA 2 per order, 25 open, about 842 and 10,520 USD), rounded to two significant digits.
 * Sell minimums are about TSLA's 0.01 token (4.21 USD). Buy caps equal TSLA's for every market.
 */
export const MAINNET_MARKETS: readonly MainnetMarketSpec[] = [
  {
    symbol: "TSLA",
    token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
    feed: "0x4A1166a659A55625345e9515b32adECea5547C38",
    feedDescription: "RHTSLA / USD",
    pool: "0xf4ACdAEEB7022862A763C9B1B885e11191c889E3",
    fee: 3000,
    stockIsToken0: true,
    maxStaleness: 18 * 3600,
    stalenessWhy: "largest weekday gap 13.5 h in 40 days (99th percentile 6.7 h), 20 rounds a day",
    sell: { maxOrder: "2", maxOpen: "25", minOrder: "0.01" },
    buy: BUY_CAPS,
    capsStatus: "decided",
    sizedAtPrice: 420.81,
  },
  {
    symbol: "NVDA",
    token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
    feed: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15",
    feedDescription: "RHNVDA / USD",
    pool: "0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3",
    fee: 500,
    stockIsToken0: false,
    maxStaleness: 8 * 3600,
    stalenessWhy: "largest weekday gap 4.1 h in 16 days (99th percentile 2.8 h), 49 rounds a day, short sample so twice the largest gap",
    sell: { maxOrder: "5.4", maxOpen: "68", minOrder: "0.03" },
    buy: BUY_CAPS,
    capsStatus: "proposal",
    sizedAtPrice: 154.83,
  },
  {
    symbol: "AMZN",
    token: "0x12f190a9F9d7D37a250758b26824B97CE941bF54",
    feed: "0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C",
    feedDescription: "Robinhood AMZN / USD",
    pool: "0x8AC92DA74AB5F3b1d024Dc1943Ad7e15Dc4179Ef",
    fee: 3000,
    stockIsToken0: true,
    maxStaleness: 22 * 3600,
    stalenessWhy: "largest weekday gap 20.6 h in 62 days (99th percentile 14.6 h), 13 rounds a day with long quiet sessions, still under the 24.4 h holiday gap",
    sell: { maxOrder: "3.2", maxOpen: "40", minOrder: "0.02" },
    buy: BUY_CAPS,
    capsStatus: "proposal",
    sizedAtPrice: 265.08,
  },
  {
    symbol: "AMD",
    token: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC",
    feed: "0x943A29E7ae51A4798823ca9eEd2ed533B2A22C72",
    feedDescription: "RHAMD / USD",
    pool: "0x48D284A2A4d3DC1b3Da08231Fe44317e7e7Aa51f",
    fee: 3000,
    stockIsToken0: false,
    maxStaleness: 6 * 3600,
    stalenessWhy: "largest weekday gap 2.4 h in 13 days (99th percentile 1.9 h), 62 rounds a day, short sample so 6 h, the testnet value",
    sell: { maxOrder: "1.9", maxOpen: "23", minOrder: "0.01" },
    buy: BUY_CAPS,
    capsStatus: "proposal",
    sizedAtPrice: 453.6,
  },
  {
    symbol: "PLTR",
    token: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A",
    feed: "0x820ABedFF239034956B7A9d2F0a331f9F075eB4c",
    feedDescription: "Robinhood PLTR / USD",
    pool: "0x851680416A4f4E1c463d45171d61ACDdBc8554c0",
    fee: 3000,
    stockIsToken0: false,
    maxStaleness: 12 * 3600,
    stalenessWhy: "largest weekday gap 8.9 h in 28 days (99th percentile 4.7 h), 29 rounds a day",
    sell: { maxOrder: "4.7", maxOpen: "58", minOrder: "0.02" },
    buy: BUY_CAPS,
    capsStatus: "proposal",
    sizedAtPrice: 180.88,
  },
];
