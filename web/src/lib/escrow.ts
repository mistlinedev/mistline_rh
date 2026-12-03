// Escrow and token reads. One multicall per refresh for the market, one eth_getLogs for every
// order event since the escrow was deployed (the RPC allows 10 million blocks per request).
import { erc20Abi, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { publicClient } from "./chain.ts";
import { deployment, type WebMarket } from "./deployment.ts";
import type { MarketChangeInput, OwnerChanges } from "./owner-changes.ts";
import { wordOf, type PoolBook } from "./pool-quote.ts";
import { isMissingFunction, isShortCapsResult, legacyCapsAbi, type PreflightState } from "./preflight.ts";

const multicallTimeAbi = parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)"]);
const escrow = { address: deployment.escrow, abi: veilstopEscrowAbi } as const;

export interface MarketState {
  market: WebMarket;
  tokenDecimals: number;
  usdgDecimals: number;
  maxSlippageBps: number;
  maxDeviationBps: number;
  maxStaleness: number;
  priceScale: bigint;
  enabled: boolean;
  feedOk: boolean;
  fresh: boolean;
  oraclePaused: boolean;
  withinBand: boolean;
  feedPrice: bigint;
  feedUpdatedAt: bigint;
  poolPrice: bigint;
  deviationBps: bigint;
  chainNow: bigint;
  /** Exposure limits from getCaps. Undefined on an escrow without caps (before the caps upgrade). */
  caps?: MarketCaps;
}

export interface SideCaps {
  maxOrder: bigint;
  maxOpen: bigint;
  /** Smallest amount per order. 0n on an escrow from before the minimum, which takes any amount above zero. */
  minOrder: bigint;
}

export interface MarketCaps {
  sell: SideCaps;
  buy: SideCaps;
  openSell: bigint;
  openBuy: bigint;
}

/**
 * getCaps on its own call, so an escrow that predates it still loads the market. Only a missing
 * function means "no caps". An escrow from before minOrder answers with two fields per side, which
 * is read again with that shape and gets a minimum of zero. Any other failure throws, because
 * treating a failed read as "no limits" would let the ticket pass an order the escrow then refuses
 * after the approve.
 */
export async function readCaps(token: Address): Promise<MarketCaps | undefined> {
  try {
    const caps = await publicClient.readContract({ ...escrow, functionName: "getCaps", args: [token] });
    return { sell: { ...caps.sell }, buy: { ...caps.buy }, openSell: caps.openSell, openBuy: caps.openBuy };
  } catch (error) {
    if (isMissingFunction(error)) return undefined;
    if (!isShortCapsResult(error)) throw error;
  }
  const caps = await publicClient.readContract({ address: deployment.escrow, abi: legacyCapsAbi, functionName: "getCaps", args: [token] });
  return { sell: { ...caps.sell, minOrder: 0n }, buy: { ...caps.buy, minOrder: 0n }, openSell: caps.openSell, openBuy: caps.openBuy };
}

/** Fresh reads for the checks that run before the wallet is asked to approve. */
export async function readPreflight(token: Address): Promise<PreflightState> {
  const [caps, [paused, status, config]] = await Promise.all([
    readCaps(token),
    publicClient.multicall({
      allowFailure: false,
      contracts: [
        { ...escrow, functionName: "paused" },
        { ...escrow, functionName: "marketStatus", args: [token] },
        { ...escrow, functionName: "getMarket", args: [token] },
      ],
    }),
  ]);
  return { paused, enabled: status.enabled, caps, maxSlippageBps: Number(config.maxSlippageBps) };
}

export async function readMarket(market: WebMarket): Promise<MarketState> {
  const capsRead = readCaps(market.token);
  const [config, status, tokenDecimals, usdgDecimals, chainNow] = await publicClient.multicall({
    allowFailure: false,
    contracts: [
      { ...escrow, functionName: "getMarket", args: [market.token] },
      { ...escrow, functionName: "marketStatus", args: [market.token] },
      { address: market.token, abi: erc20Abi, functionName: "decimals" },
      { ...escrow, functionName: "usdgDecimals" },
      { address: deployment.multicall3, abi: multicallTimeAbi, functionName: "getCurrentBlockTimestamp" },
    ],
  });
  return {
    market,
    tokenDecimals: Number(tokenDecimals),
    usdgDecimals: Number(usdgDecimals),
    maxSlippageBps: Number(config.maxSlippageBps),
    maxDeviationBps: Number(config.maxDeviationBps),
    maxStaleness: Number(config.maxStaleness),
    priceScale: config.priceScale,
    enabled: status.enabled,
    feedOk: status.feedOk,
    fresh: status.fresh,
    oraclePaused: status.oraclePaused,
    withinBand: status.withinBand,
    feedPrice: status.feedPrice,
    feedUpdatedAt: status.feedUpdatedAt,
    poolPrice: status.poolPrice,
    deviationBps: status.deviationBps,
    chainNow,
    caps: await capsRead,
  };
}

export interface Balances {
  eth: bigint;
  usdg: bigint;
  tokens: Record<string, bigint>;
}

export async function readBalances(owner: Address): Promise<Balances> {
  const [eth, usdg, ...tokens] = await Promise.all([
    publicClient.getBalance({ address: owner }),
    publicClient.readContract({ address: deployment.usdg, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
    ...deployment.markets.map((m) => publicClient.readContract({ address: m.token, abi: erc20Abi, functionName: "balanceOf", args: [owner] })),
  ]);
  return { eth, usdg, tokens: Object.fromEntries(deployment.markets.map((m, i) => [m.symbol, tokens[i]])) };
}

export interface ExecutionInfo {
  tx: Hex;
  block: bigint;
  kind: number;
  triggerPrice: bigint;
  slippageBps: number;
  trailBps: number;
  /** Feed round and price a trailing stop measured from, zero for the other kinds. */
  peakRoundId: bigint;
  peakPrice: bigint;
  commitment: Hex;
  feedPrice: bigint;
  feedUpdatedAt: bigint;
  poolPrice: bigint;
  minOut: bigint;
  amountOut: bigint;
}

export interface OrderRecord {
  id: bigint;
  owner: Address;
  /** True when the order escrows USDG to buy `token`. `amount` is then USDG and a fill pays out the token. */
  buy: boolean;
  token: Address;
  amount: bigint;
  expiry: bigint;
  commitments: Hex[];
  createdTx: Hex;
  createdBlock: bigint;
  status: number;
  executed?: ExecutionInfo;
  cancelledTx?: Hex;
}

const ZERO = `0x${"0".repeat(64)}` as Hex;
const LOG_WINDOW = 9_000_000n;

/** Every order on the escrow, newest first, with its fill or cancel attached. */
export async function readOrders(): Promise<OrderRecord[]> {
  // No topic filter: the Robinhood RPC allows 10 million blocks per eth_getLogs, but only
  // 100,000 once a topic position holds several values. The escrow emits few other events.
  // At about 2.7 blocks a second, 10 million blocks are about six weeks, so read in windows.
  // cacheTime 0: viem reuses a block number for 4 seconds, which is about ten blocks here, so a
  // read right after a receipt could end before the block that holds the new order.
  const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
  const raw = [];
  for (let from = deployment.escrowBlock; from <= latest; from += LOG_WINDOW) {
    const to = from + LOG_WINDOW - 1n < latest ? from + LOG_WINDOW - 1n : latest;
    raw.push(...(await publicClient.getLogs({ address: deployment.escrow, fromBlock: from, toBlock: to })));
  }
  const logs = parseEventLogs({
    abi: veilstopEscrowAbi,
    logs: raw,
    eventName: ["OrderCreated", "OrderCancelled", "OrderExecuted"],
  }) as unknown as Array<{ eventName: string; args: any; transactionHash: Hex; blockNumber: bigint }>;
  const orders = new Map<bigint, OrderRecord>();
  for (const log of logs) {
    const a = log.args;
    if (log.eventName === "OrderCreated") {
      orders.set(a.orderId, {
        id: a.orderId,
        owner: a.owner,
        buy: Boolean(a.buy),
        token: a.token,
        amount: a.amount,
        expiry: a.expiry,
        commitments: [a.commitmentA, a.commitmentB].filter((c: Hex) => c !== ZERO),
        createdTx: log.transactionHash,
        createdBlock: log.blockNumber,
        status: 1,
      });
    }
    const order = orders.get(a.orderId);
    if (!order) continue;
    if (log.eventName === "OrderCancelled") {
      order.status = 3;
      order.cancelledTx = log.transactionHash;
    }
    if (log.eventName === "OrderExecuted") {
      order.status = 2;
      order.executed = {
        tx: log.transactionHash,
        block: log.blockNumber,
        kind: Number(a.params.kind),
        triggerPrice: a.params.triggerPrice,
        slippageBps: Number(a.params.slippageBps),
        trailBps: Number(a.params.trailBps),
        peakRoundId: a.report.peakRoundId,
        peakPrice: a.report.peakPrice,
        commitment: a.report.commitment,
        feedPrice: a.report.feedPrice,
        feedUpdatedAt: a.report.feedUpdatedAt,
        poolPrice: a.report.poolPrice,
        minOut: a.report.minOut,
        amountOut: a.report.amountOut,
      };
    }
  }
  return [...orders.values()].sort((x, y) => (x.id < y.id ? 1 : -1));
}

/** The agent address the escrow accepts executions from, read from the contract itself. */
export const readEscrowAgent = () => publicClient.readContract({ ...escrow, functionName: "agent" });

/**
 * The change delay and every queued owner change. Null for an escrow from before the delay (v5 and
 * older), whose owner changes apply at once. Other failures throw.
 */
export async function readOwnerChanges(): Promise<OwnerChanges | null> {
  let changeDelay: bigint;
  try {
    changeDelay = await publicClient.readContract({ ...escrow, functionName: "changeDelay" });
  } catch (error) {
    if (isMissingFunction(error)) return null;
    throw error;
  }
  const [[gracePeriod, agent], markets, configs] = await Promise.all([
    publicClient.multicall({
      allowFailure: false,
      contracts: [
        { ...escrow, functionName: "CHANGE_GRACE_PERIOD" },
        { ...escrow, functionName: "getPendingAgent" },
      ],
    }),
    publicClient.multicall({
      allowFailure: false,
      contracts: deployment.markets.map((m) => ({ ...escrow, functionName: "getPendingMarket", args: [m.token] }) as const),
    }),
    publicClient.multicall({
      allowFailure: false,
      contracts: deployment.markets.map((m) => ({ ...escrow, functionName: "getMarket", args: [m.token] }) as const),
    }),
  ]);
  return {
    changeDelay,
    gracePeriod,
    agent: agent.readyAt === 0n ? undefined : { agent: agent.agent, readyAt: agent.readyAt },
    markets: markets.flatMap((p, i) => {
      if (p.readyAt === 0n) return [];
      const input: MarketChangeInput = { ...p.input };
      const c = configs[i];
      const current: MarketChangeInput = {
        feed: c.feed,
        pool: c.pool,
        maxStaleness: Number(c.maxStaleness),
        maxDeviationBps: Number(c.maxDeviationBps),
        maxSlippageBps: Number(c.maxSlippageBps),
        checkOraclePaused: c.checkOraclePaused,
      };
      return [{ symbol: deployment.markets[i].symbol, token: deployment.markets[i].token, input, current, readyAt: p.readyAt }];
    }),
  };
}

const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function tickBitmap(int16 wordPosition) view returns (uint256)",
  "function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)",
]);

/** Bitmap words read on each side of the current one. One word spans 256 tick spacings, a factor of about 4.6 in price at spacing 60. */
const POOL_WORDS_EACH_SIDE = 2;

/**
 * The market pool's state for a local quote (pool-quote.ts): slot0 and the active liquidity, the
 * tickBitmap words around the price and the liquidityNet of every initialized tick in them. Three
 * multicalls, all reads.
 */
export async function readPoolBook(market: WebMarket): Promise<PoolBook> {
  const pool = { address: market.pool, abi: poolAbi } as const;
  const [slot0, liquidity, fee, tickSpacing] = await publicClient.multicall({
    allowFailure: false,
    contracts: [
      { ...pool, functionName: "slot0" },
      { ...pool, functionName: "liquidity" },
      { ...pool, functionName: "fee" },
      { ...pool, functionName: "tickSpacing" },
    ],
  });
  const center = wordOf(Math.floor(slot0[1] / tickSpacing));
  const positions: number[] = [];
  for (let d = -POOL_WORDS_EACH_SIDE; d <= POOL_WORDS_EACH_SIDE; d++) positions.push(center + d);
  const bitmaps = await publicClient.multicall({
    allowFailure: false,
    contracts: positions.map((w) => ({ ...pool, functionName: "tickBitmap", args: [w] }) as const),
  });
  const words = new Map(positions.map((w, i) => [w, bitmaps[i]] as const));
  const initialized: number[] = [];
  for (const [w, bits] of words) for (let b = 0; b < 256; b++) if ((bits >> BigInt(b)) & 1n) initialized.push((w * 256 + b) * tickSpacing);
  const ticks = initialized.length
    ? await publicClient.multicall({ allowFailure: false, contracts: initialized.map((t) => ({ ...pool, functionName: "ticks", args: [t] }) as const) })
    : [];
  return {
    sqrtPriceX96: slot0[0],
    tick: slot0[1],
    liquidity,
    fee,
    tickSpacing,
    words,
    liquidityNet: new Map(initialized.map((t, i) => [t, ticks[i][1]] as const)),
  };
}

/**
 * The slippage limit the escrow stored with each order when it was created (escrow v6 and later).
 * It refuses any leg above it for the order's whole life, whatever the market's limit is now.
 */
export async function readOrderSlippageLimits(ids: readonly bigint[]): Promise<Map<bigint, number>> {
  if (ids.length === 0) return new Map();
  const orders = await publicClient.multicall({
    allowFailure: false,
    contracts: ids.map((id) => ({ ...escrow, functionName: "getOrder", args: [id] }) as const),
  });
  return new Map(ids.map((id, i) => [id, Number(orders[i].maxSlippageBps)] as const));
}

export async function readAllowance(owner: Address, token: Address): Promise<bigint> {
  return publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, deployment.escrow] });
}
