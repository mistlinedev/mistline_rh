// Decision rule for the testnet price mirror. Pure, so the unit tests and the VPS runner
// share it. The mirror copies the mainnet Chainlink TSLA answer to the testnet feed only when
// mainnet has something new and fresh, so testnet goes stale whenever mainnet does (nights,
// weekends, holidays) and orders wait exactly as they would on mainnet.

/** Mainnet Chainlink TSLA/USD feed on Robinhood Chain, same as mainnetAddresses in @veilstop/shared. */
export const MAINNET_TSLA_FEED = "0x4A1166a659A55625345e9515b32adECea5547C38";

export interface Round {
  answer: bigint;
  updatedAt: bigint;
}

export interface MirrorInput {
  mainnet: Round;
  testnet: Round;
  now: bigint;
  /** Market maxStaleness of the testnet escrow, in seconds. */
  maxStaleness: bigint;
  /** Current pool price in feed units (8 decimals). */
  poolPrice: bigint;
  /** Pool gap from the feed price, in basis points, that triggers a pool move. */
  realignBps: bigint;
}

export interface MirrorPlan {
  pushFeed: boolean;
  /** Feed price the pool is aligned to after this run. */
  target: bigint;
  movePool: boolean;
  gapBps: bigint;
  reason: string;
}

export function gapBps(pool: bigint, feed: bigint): bigint {
  if (feed <= 0n) throw new Error("feed price must be positive");
  const gap = pool > feed ? pool - feed : feed - pool;
  return (gap * 10_000n + feed - 1n) / feed;
}

export function planMirror(i: MirrorInput): MirrorPlan {
  if (i.mainnet.answer <= 0n) throw new Error("mainnet answer must be positive");
  const mainnetFresh = i.now - i.mainnet.updatedAt <= i.maxStaleness;
  const newRound = i.mainnet.updatedAt > i.testnet.updatedAt;
  const differs = i.mainnet.answer !== i.testnet.answer;
  const pushFeed = mainnetFresh && (newRound || differs);
  const target = pushFeed ? i.mainnet.answer : i.testnet.answer;
  const gap = gapBps(i.poolPrice, target);
  const movePool = gap > i.realignBps;
  let reason: string;
  if (!mainnetFresh) reason = "mainnet stale, testnet left to go stale too";
  else if (pushFeed) reason = newRound ? "new mainnet round" : "mainnet answer differs";
  else reason = "testnet already mirrors the latest mainnet round";
  return { pushFeed, target, movePool, gapBps: gap, reason };
}
