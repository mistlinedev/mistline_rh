// The M3 checks of the agent watch: the agent's ETH on Robinhood Chain, the NEAR
// sponsor's balance and each market's Chainlink feed. Pure, like src/agent-watch.ts: the timer script
// reads the chain and this decides. Each check alerts once when it goes bad and once when it
// recovers, never on every run. A failed read changes nothing, and a run of failed Robinhood Chain
// reads alerts once, because then the balance and feed checks are blind.
import { LAST_CALENDAR_YEAR, marketMsBetween, type MarketHours } from "./market-hours.ts";

export interface ChecksState {
  /** True while the agent's ETH is below the limit, undefined before the first good read. */
  agentEthLow?: boolean;
  /** True while the sponsor's NEAR is below the limit, undefined before the first good read. */
  sponsorLow?: boolean;
  /** Markets whose feed was alerted as stale, by symbol. */
  staleFeeds?: string[];
  /** Consecutive runs in which every Robinhood Chain read failed. */
  chainFailures?: number;
  /** The year the missing market calendar was reported for, so it is sent once a year. */
  calendarWarnedYear?: number;
}

export interface FeedReading {
  symbol: string;
  /** updatedAt of the feed's latest round in seconds, undefined when the read failed. */
  updatedAtSec?: number;
}

export interface Readings {
  /** Undefined when the check is off or the read failed (see `agentEthRead`). */
  agentEthWei?: bigint;
  sponsorYocto?: bigint;
  feeds: FeedReading[];
}

export interface ChecksConfig {
  /** Off when undefined. */
  agentEth?: { address: string; minWei: bigint };
  /** Off when undefined. */
  sponsor?: { account: string; minYocto: bigint };
  /** Market time a feed may go without a new round, per symbol, in ms. */
  feedLimitMs: (symbol: string) => number;
  marketHours: MarketHours;
}

export interface ChecksDecision {
  state: ChecksState;
  lines: string[];
}

/** Alert after this many runs in a row with no Robinhood Chain read at all (5 minutes apart). */
export const CHAIN_FAILURE_ALERT_RUNS = 3;
/** Default FEED_STALE_MINUTES: 7 hours of regular session time, a whole session (6.5 h) plus a margin. */
export const DEFAULT_FEED_STALE_MINUTES = 420;
/** Public RPC of each Robinhood Chain by chain id, the default of ROBINHOOD_RPC_URL. */
export const ROBINHOOD_RPC: Record<number, string> = { 46630: "https://rpc.testnet.chain.robinhood.com", 4663: "https://rpc.mainnet.chain.robinhood.com" };

/**
 * The Robinhood Chain RPC of the balance and feed checks: ROBINHOOD_RPC_URL, else the public RPC of
 * the deployment's chain. Throws when there are markets or an agent address to check but no RPC,
 * because the checks would otherwise be off without a word.
 */
export function chainRpcUrl(override: string | undefined, chainId: number | undefined, marketCount: number, agentAddress: string | undefined): string | undefined {
  const url = override?.trim() || (chainId === undefined ? undefined : ROBINHOOD_RPC[chainId]);
  if (!url && (marketCount > 0 || agentAddress)) {
    throw new Error(`No Robinhood Chain RPC for chain id ${chainId ?? "(none)"}: set ROBINHOOD_RPC_URL, or the agent's ETH and feed checks cannot run`);
  }
  return url;
}

/** Default AGENT_MIN_ETH: about 150 fills at the mainnet gas price read on 2026-12-02. */
export const DEFAULT_AGENT_MIN_ETH = "0.001";
/** Default SPONSOR_MIN_NEAR: two agent boots at 1.5 NEAR each. */
export const DEFAULT_SPONSOR_MIN_NEAR = "3";

const formatUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)} h`;

/** A decimal amount in base units, rounded down. Throws on anything but plain digits with one point. */
export function parseUnits(text: string, decimals: number, name: string): bigint {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`${name} must be a plain decimal number, got ${JSON.stringify(text)}`);
  const [whole, frac = ""] = t.split(".");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** Base units as a decimal with up to `digits` decimals, rounded down. */
export function formatUnits(value: bigint, decimals: number, digits: number): string {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const frac = ((value % scale) * 10n ** BigInt(digits)) / scale;
  const f = frac.toString().padStart(digits, "0").replace(/0+$/, "");
  return f ? `${whole}.${f}` : whole.toString();
}

/**
 * FEED_STALE_MINUTES as a lookup: a plain number is the limit of every market, and SYMBOL=minutes
 * pairs separated by commas set single markets, for example "420,AAPL=720". Throws on anything else.
 */
export function parseFeedLimits(text: string | undefined): (symbol: string) => number {
  let fallback = DEFAULT_FEED_STALE_MINUTES;
  const bySymbol = new Map<string, number>();
  for (const part of (text ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(?:([A-Za-z0-9.]+)=)?(\d+(?:\.\d+)?)$/.exec(part);
    if (!m || Number(m[2]) <= 0) throw new Error(`FEED_STALE_MINUTES takes minutes or SYMBOL=minutes, got ${JSON.stringify(part)}`);
    if (m[1]) bySymbol.set(m[1].toUpperCase(), Number(m[2]));
    else fallback = Number(m[2]);
  }
  return (symbol) => (bySymbol.get(symbol.toUpperCase()) ?? fallback) * 60_000;
}

/** FEED_HOURS: "regular" (default) or "extended". */
export function parseMarketHours(text: string | undefined): MarketHours {
  const v = (text ?? "").trim() || "regular";
  if (v !== "regular" && v !== "extended") throw new Error(`FEED_HOURS must be regular or extended, got ${JSON.stringify(text)}`);
  return v;
}

/** The fields of a saved ChecksState that have the right shape. */
export function parseChecksState(value: unknown): ChecksState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const out: ChecksState = {};
  if (typeof v.agentEthLow === "boolean") out.agentEthLow = v.agentEthLow;
  if (typeof v.sponsorLow === "boolean") out.sponsorLow = v.sponsorLow;
  if (Array.isArray(v.staleFeeds) && v.staleFeeds.every((s) => typeof s === "string")) out.staleFeeds = [...v.staleFeeds];
  if (typeof v.chainFailures === "number" && Number.isInteger(v.chainFailures) && v.chainFailures >= 0) out.chainFailures = v.chainFailures;
  if (typeof v.calendarWarnedYear === "number" && Number.isInteger(v.calendarWarnedYear)) out.calendarWarnedYear = v.calendarWarnedYear;
  return out;
}

/**
 * The return data of latestRoundData() (roundId, answer, startedAt, updatedAt, answeredInRound), or
 * undefined when it is not five words or carries no time.
 */
export function decodeLatestRound(hex: string): { roundId: bigint; answer: bigint; updatedAtSec: number } | undefined {
  if (!/^0x[0-9a-fA-F]{320}$/.test(hex)) return undefined;
  const word = (i: number) => BigInt(`0x${hex.slice(2 + 64 * i, 66 + 64 * i)}`);
  const updatedAtSec = Number(word(3));
  if (updatedAtSec <= 0) return undefined;
  return { roundId: word(0), answer: BigInt.asIntN(256, word(1)), updatedAtSec };
}

/**
 * The next state and the lines to send. A balance check only runs when it is configured and its read
 * worked. A feed counts as stale once the market time since its last round is above its limit, so
 * nights, weekends and NYSE holidays never count.
 */
export function decideChecks(prev: ChecksState, readings: Readings, nowMs: number, config: ChecksConfig): ChecksDecision {
  const state: ChecksState = { ...prev };
  const lines: string[] = [];

  if (config.agentEth && readings.agentEthWei !== undefined) {
    const low = readings.agentEthWei < config.agentEth.minWei;
    const shown = `${formatUnits(readings.agentEthWei, 18, 6)} ETH`;
    if (low && prev.agentEthLow !== true) {
      lines.push(`Mistline watch: the agent's Robinhood Chain address ${config.agentEth.address} holds ${shown}, below ${formatUnits(config.agentEth.minWei, 18, 6)} ETH. Fills stop when it runs out of gas money. Top it up.`);
    } else if (!low && prev.agentEthLow === true) {
      lines.push(`Mistline watch: the agent's ETH is back above the limit, ${shown}.`);
    }
    state.agentEthLow = low;
  }

  if (config.sponsor && readings.sponsorYocto !== undefined) {
    const low = readings.sponsorYocto < config.sponsor.minYocto;
    const shown = `${formatUnits(readings.sponsorYocto, 24, 3)} NEAR`;
    if (low && prev.sponsorLow !== true) {
      lines.push(`Mistline watch: the NEAR sponsor ${config.sponsor.account} has ${shown} available, below ${formatUnits(config.sponsor.minYocto, 24, 3)} NEAR. A new agent boot may not get funded. Top it up.`);
    } else if (!low && prev.sponsorLow === true) {
      lines.push(`Mistline watch: the NEAR sponsor is back above the limit, ${shown}.`);
    }
    state.sponsorLow = low;
  }

  const alerted = new Set(prev.staleFeeds ?? []);
  for (const feed of readings.feeds) {
    if (feed.updatedAtSec === undefined) continue;
    const lastMs = feed.updatedAtSec * 1000;
    const quietMs = marketMsBetween(lastMs, nowMs, config.marketHours);
    const limitMs = config.feedLimitMs(feed.symbol);
    const stale = quietMs > limitMs;
    if (stale && !alerted.has(feed.symbol)) {
      alerted.add(feed.symbol);
      lines.push(
        `Mistline watch: the ${feed.symbol} feed has published no round for ${hours(quietMs)} of ${config.marketHours} market hours (last round ${formatUtc(lastMs)}, limit ${hours(limitMs)}). Fills on ${feed.symbol} wait until it is fresh. On testnet check the price mirror.`,
      );
    } else if (!stale && alerted.has(feed.symbol)) {
      alerted.delete(feed.symbol);
      lines.push(`Mistline watch: the ${feed.symbol} feed is publishing again, last round ${formatUtc(lastMs)}.`);
    }
  }
  // A market removed from the deployment drops out, so its old alert does not stay forever.
  const current = new Set(readings.feeds.map((f) => f.symbol));
  for (const symbol of alerted) if (!current.has(symbol)) alerted.delete(symbol);
  if (alerted.size > 0 || prev.staleFeeds !== undefined) state.staleFeeds = [...alerted].sort();

  // Blind runs: every configured Robinhood Chain read failed (the agent's ETH and every feed).
  const chainReads = (config.agentEth ? 1 : 0) + readings.feeds.length;
  const chainGood = (config.agentEth && readings.agentEthWei !== undefined ? 1 : 0) + readings.feeds.filter((f) => f.updatedAtSec !== undefined).length;
  if (chainReads > 0) {
    const failures = chainGood === 0 ? (prev.chainFailures ?? 0) + 1 : 0;
    if (failures === CHAIN_FAILURE_ALERT_RUNS) {
      lines.push(`Mistline watch: could not read Robinhood Chain ${failures} times in a row, so the balance and feed checks are blind. Check the RPC.`);
    }
    state.chainFailures = failures;
  }

  const year = new Date(nowMs).getUTCFullYear();
  if (readings.feeds.length > 0 && year > LAST_CALENDAR_YEAR && prev.calendarWarnedYear !== year) {
    // Without the exchange calendar a holiday counts as a session, which can only alert early.
    lines.push(`Mistline watch: the market calendar in src/market-hours.ts ends in ${LAST_CALENDAR_YEAR}. Add the NYSE holidays of ${year}.`);
    state.calendarWarnedYear = year;
  }
  return { state, lines };
}
