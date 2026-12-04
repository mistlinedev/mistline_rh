// Chain reads and the simulation behind scripts/deploy-mainnet.ts. The decisions live in
// mainnet-deploy.ts, this file only fetches what they decide on.
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  erc20Abi,
  getContractAddress,
  http,
  parseAbi,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { robinhoodMainnet, veilstopEscrowAbi } from "@veilstop/shared";

import { MULTICALL3, UNISWAP_V3_FACTORY, USDG, type MainnetMarketSpec } from "./mainnet-config.ts";
import {
  capsUnits,
  codeMatches,
  marketInput,
  type Action,
  type ChainMarket,
  type EscrowReads,
  type MarketReads,
  type SideCaps,
} from "./mainnet-deploy.ts";

export const feedAbi = parseAbi([
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function phaseId() view returns (uint16)",
  "function aggregator() view returns (address)",
]);
export const poolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);
export const factoryAbi = parseAbi(["function getPool(address, address, uint24) view returns (address)"]);
export const stockAbi = parseAbi(["function oraclePaused() view returns (bool)"]);
const escrowAbi = veilstopEscrowAbi as Abi;

/** The escrow build in contracts/out: creation code, runtime code and where the immutables sit. */
export interface EscrowBuild {
  abi: Abi;
  bytecode: Hex;
  deployedBytecode: Hex;
  immutables: Record<string, { start: number; length: number }[]>;
}

/** The forge artifact of the escrow. contracts/out is gitignored, so the deploy ties it to a commit itself. */
export const ESCROW_ARTIFACT = new URL("../../contracts/out/VeilstopEscrow.sol/VeilstopEscrow.json", import.meta.url);

export function escrowBuild(): EscrowBuild {
  const json = JSON.parse(readFileSync(ESCROW_ARTIFACT, "utf8"));
  return { abi: json.abi as Abi, bytecode: json.bytecode.object as Hex, deployedBytecode: json.deployedBytecode.object as Hex, immutables: json.deployedBytecode.immutableReferences ?? {} };
}

const hasCode = async (client: PublicClient, address: Address) => ((await client.getCode({ address })) ?? "0x") !== "0x";

/** Token, feed and pool facts of one market, plus the feed's phase and aggregator for the report. */
export async function readMarket(client: PublicClient, spec: MainnetMarketSpec): Promise<MarketReads & { phaseId: number; aggregator: Address; liquidity: bigint; sqrtPriceX96: bigint }> {
  const [tokenHasCode, feedHasCode, poolHasCode] = await Promise.all([hasCode(client, spec.token), hasCode(client, spec.feed), hasCode(client, spec.pool)]);
  const results = await client.multicall({
    allowFailure: true,
    multicallAddress: MULTICALL3,
    contracts: [
      { address: spec.token, abi: erc20Abi, functionName: "symbol" },
      { address: spec.token, abi: erc20Abi, functionName: "decimals" },
      { address: spec.token, abi: stockAbi, functionName: "oraclePaused" },
      { address: spec.feed, abi: feedAbi, functionName: "description" },
      { address: spec.feed, abi: feedAbi, functionName: "decimals" },
      { address: spec.feed, abi: feedAbi, functionName: "latestRoundData" },
      { address: spec.pool, abi: poolAbi, functionName: "token0" },
      { address: spec.pool, abi: poolAbi, functionName: "token1" },
      { address: spec.pool, abi: poolAbi, functionName: "fee" },
      { address: UNISWAP_V3_FACTORY, abi: factoryAbi, functionName: "getPool", args: [spec.token, USDG, spec.fee] },
      { address: USDG, abi: erc20Abi, functionName: "decimals" },
      { address: spec.feed, abi: feedAbi, functionName: "phaseId" },
      { address: spec.feed, abi: feedAbi, functionName: "aggregator" },
      { address: spec.pool, abi: poolAbi, functionName: "liquidity" },
      { address: spec.pool, abi: poolAbi, functionName: "slot0" },
    ],
  });
  const ok = <T>(i: number, fallback: T): T => (results[i].status === "success" ? (results[i].result as T) : fallback);
  const round = ok<readonly [bigint, bigint, bigint, bigint, bigint]>(5, [0n, 0n, 0n, 0n, 0n]);
  return {
    tokenHasCode,
    tokenSymbol: ok(0, "<no symbol()>"),
    tokenDecimals: Number(ok(1, -1)),
    // A token without oraclePaused() cannot be listed with the check on, so a failed read counts as paused.
    oraclePaused: ok(2, true),
    feedHasCode,
    feedDescription: ok(3, "<no description()>"),
    feedDecimals: Number(ok(4, -1)),
    feedAnswer: round[1],
    feedUpdatedAt: round[3],
    poolHasCode,
    poolToken0: ok(6, zeroAddress),
    poolToken1: ok(7, zeroAddress),
    poolFee: Number(ok(8, -1)),
    factoryPool: ok(9, zeroAddress),
    usdgDecimals: Number(ok(10, -1)),
    phaseId: Number(ok(11, 0)),
    aggregator: ok(12, zeroAddress),
    liquidity: ok<bigint>(13, 0n),
    sqrtPriceX96: ok<readonly [bigint, ...unknown[]]>(14, [0n])[0],
  };
}

type Caps = { sell: SideCaps; buy: SideCaps };
const capsOf = (raw: { sell: SideCaps; buy: SideCaps }): Caps => ({
  sell: { maxOrder: raw.sell.maxOrder, maxOpen: raw.sell.maxOpen, minOrder: raw.sell.minOrder },
  buy: { maxOrder: raw.buy.maxOrder, maxOpen: raw.buy.maxOpen, minOrder: raw.buy.minOrder },
});
const marketOf = (m: ChainMarket): ChainMarket => ({
  enabled: m.enabled,
  checkOraclePaused: m.checkOraclePaused,
  tokenIsToken0: m.tokenIsToken0,
  feedDecimals: Number(m.feedDecimals),
  maxStaleness: Number(m.maxStaleness),
  maxDeviationBps: Number(m.maxDeviationBps),
  maxSlippageBps: Number(m.maxSlippageBps),
  feed: m.feed,
  pool: m.pool,
  priceScale: m.priceScale,
});

/** The read calls of the read-back, so the live read and the simulation decode the same answers. */
function readCalls(markets: readonly MainnetMarketSpec[]) {
  const calls: { functionName: string; args?: unknown[]; key: string }[] = [
    { functionName: "owner", key: "owner" },
    { functionName: "pendingOwner", key: "pendingOwner" },
    { functionName: "agent", key: "agent" },
    { functionName: "getPendingAgent", key: "pendingAgent" },
    { functionName: "changeDelay", key: "changeDelay" },
    { functionName: "usdg", key: "usdg" },
    { functionName: "paused", key: "paused" },
  ];
  for (const m of markets) {
    calls.push(
      { functionName: "getMarket", args: [m.token], key: `${m.symbol}.config` },
      { functionName: "getCaps", args: [m.token], key: `${m.symbol}.caps` },
      { functionName: "getPendingMarket", args: [m.token], key: `${m.symbol}.pending` },
      { functionName: "marketStatus", args: [m.token], key: `${m.symbol}.status` },
    );
  }
  return calls;
}

function assemble(values: Record<string, any>, markets: readonly MainnetMarketSpec[], codeMatchesBuild: boolean, marketTokens: Address[]): EscrowReads {
  const out: EscrowReads = {
    codeMatchesBuild,
    owner: values.owner,
    pendingOwner: values.pendingOwner,
    agent: values.agent,
    pendingAgent: { agent: values.pendingAgent.agent, readyAt: BigInt(values.pendingAgent.readyAt) },
    changeDelay: values.changeDelay,
    usdg: values.usdg,
    paused: values.paused,
    marketTokens,
    markets: {},
  };
  for (const m of markets) {
    out.markets[m.symbol] = {
      config: marketOf(values[`${m.symbol}.config`]),
      caps: capsOf(values[`${m.symbol}.caps`]),
      pendingReadyAt: BigInt(values[`${m.symbol}.pending`].readyAt),
      status: { feedOk: Boolean(values[`${m.symbol}.status`].feedOk) },
    };
  }
  return out;
}

/** True for a node's refusal of the eth_getLogs block range or result size, not for other errors. */
export function isLogRangeRefusal(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${(error as { details?: string }).details ?? ""}` : String(error);
  return /block range|range (is )?too (large|wide)|range limit|exceed|too many (results|logs|blocks)|query returned more than|response size/i.test(text);
}

const publicFallback = (): PublicClient => createPublicClient({ chain: robinhoodMainnet, transport: http(robinhoodMainnet.rpcUrls.default.http[0]) }) as PublicClient;

/**
 * Tokens of every MarketUpdated event of the escrow from `fromBlock` to the provider's head, read once.
 * When the provider refuses the range (Alchemy's free tier allows 10 blocks), the same range is read
 * from the chain's public RPC, but only after it serves the same chain and the same block hash at that
 * head (audit F11-04, F11-05). Undefined when no source gives a trustworthy answer.
 */
export async function marketTokensFromLogs(
  client: PublicClient,
  escrow: Address,
  fromBlock: bigint,
  fallback: () => PublicClient = publicFallback,
  log: (line: string) => void = console.log,
): Promise<Address[] | undefined> {
  const scan = async (c: PublicClient, toBlock: bigint) => {
    const logs = await c.getContractEvents({ address: escrow, abi: veilstopEscrowAbi, eventName: "MarketUpdated", fromBlock, toBlock });
    return [...new Set(logs.map((l) => (l.args as { token: Address }).token))];
  };
  let head: bigint;
  try {
    head = await client.getBlockNumber();
  } catch {
    return undefined;
  }
  try {
    return await scan(client, head);
  } catch (error) {
    if (!isLogRangeRefusal(error)) return undefined;
  }
  try {
    const other = fallback();
    // The public RPC can trail the provider by a block or two: compare and scan at the lower head.
    const otherHead = await other.getBlockNumber();
    const at = otherHead < head ? otherHead : head;
    const [chainA, chainB, blockA, blockB] = await Promise.all([client.getChainId(), other.getChainId(), client.getBlock({ blockNumber: at }), other.getBlock({ blockNumber: at })]);
    if (chainA !== chainB || blockA.hash !== blockB.hash) {
      log(`MarketUpdated scan: the fallback RPC disagrees with the provider at block ${at}, the market set stays unproven`);
      return undefined;
    }
    const tokens = await scan(other, at);
    log(`MarketUpdated logs read from ${new URL(other.transport.url ?? "http://unknown").host} (the provider refused the range), blocks ${fromBlock} to ${at}`);
    return tokens;
  } catch {
    return undefined;
  }
}

/** The read-back of a live escrow. */
export async function readEscrow(client: PublicClient, escrow: Address, escrowBlock: bigint, markets: readonly MainnetMarketSpec[], build: EscrowBuild): Promise<EscrowReads & { logsRead: boolean }> {
  const calls = readCalls(markets);
  const results = await client.multicall({
    allowFailure: false,
    multicallAddress: MULTICALL3,
    contracts: calls.map((c) => ({ address: escrow, abi: escrowAbi, functionName: c.functionName, args: c.args ?? [] })),
  });
  const values: Record<string, any> = {};
  calls.forEach((c, i) => (values[c.key] = results[i]));
  const code = (await client.getCode({ address: escrow })) ?? "0x";
  const tokens = await marketTokensFromLogs(client, escrow, escrowBlock);
  return { ...assemble(values, markets, codeMatches(build.deployedBytecode, build.immutables, code), tokens ?? []), logsRead: tokens !== undefined };
}

/** Calldata of one planned action. */
export function actionData(action: Action, ctx: { build: EscrowBuild; deployer: Address; agent: Address; admin: Address; changeDelay: bigint; markets: readonly MainnetMarketSpec[] }): { create: boolean; data: Hex; label: string } {
  if (action.kind === "deploy") {
    // The deployer owns the escrow until the setup is done, then hands it to the admin.
    const data = encodeDeployData({ abi: ctx.build.abi, bytecode: ctx.build.bytecode, args: [ctx.deployer, USDG, ctx.agent, ctx.changeDelay] });
    return { create: true, data, label: "deploy VeilstopEscrow" };
  }
  if (action.kind === "transferOwnership") {
    return { create: false, data: encodeFunctionData({ abi: escrowAbi, functionName: "transferOwnership", args: [ctx.admin] }), label: `transferOwnership to ${ctx.admin}` };
  }
  const spec = ctx.markets.find((m) => m.symbol === action.symbol);
  if (!spec) throw new Error(`no ${action.symbol} in the config`);
  if (action.kind === "setMarket") {
    return { create: false, data: encodeFunctionData({ abi: escrowAbi, functionName: "setMarket", args: [spec.token, marketInput(spec)] }), label: `setMarket ${spec.symbol}` };
  }
  const caps = capsUnits(spec);
  return { create: false, data: encodeFunctionData({ abi: escrowAbi, functionName: "setCaps", args: [spec.token, caps.sell, caps.buy] }), label: `setCaps ${spec.symbol}` };
}

export interface Simulation {
  escrow: Address;
  /** Gas of each planned action, in order. */
  gas: { label: string; gasUsed: bigint }[];
  /** The read-back as it stands after the planned actions. */
  reads: EscrowReads;
  failures: string[];
}

/**
 * Runs the planned actions and then the read-back in one eth_simulateV1 block, so check proves the
 * whole sequence and its end state without sending anything.
 */
export async function simulate(
  client: PublicClient,
  actions: Action[],
  ctx: { build: EscrowBuild; deployer: Address; agent: Address; admin: Address; changeDelay: bigint; markets: readonly MainnetMarketSpec[]; escrow?: Address; escrowBlock?: bigint; nonce?: number },
): Promise<Simulation> {
  // The pending nonce is the one the deploy transaction gets, so the predicted address is the real one.
  const nonce = ctx.nonce ?? (await client.getTransactionCount({ address: ctx.deployer, blockTag: "pending" }));
  const escrow = ctx.escrow ?? getContractAddress({ from: ctx.deployer, nonce: BigInt(nonce) });
  const planned = actions.map((a) => actionData(a, ctx));
  const reads = readCalls(ctx.markets);
  const calls = [
    ...planned.map((p) => (p.create ? { from: ctx.deployer, data: p.data } : { from: ctx.deployer, to: escrow, data: p.data })),
    ...reads.map((r) => ({ from: ctx.deployer, to: escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: r.functionName, args: r.args ?? [] }) })),
  ];
  const response = (await client.request({
    method: "eth_simulateV1" as never,
    params: [{ blockStateCalls: [{ calls }], validation: false }, "latest"] as never,
  })) as { calls: { status: Hex; gasUsed: Hex; returnData: Hex; logs: { address: Address; topics: Hex[]; data: Hex }[]; error?: { message?: string } }[] }[];
  const results = response[0].calls;
  const failures: string[] = [];
  const gas = planned.map((p, i) => {
    if (results[i].status !== "0x1") failures.push(`${p.label} fails in the simulation: ${results[i].error?.message ?? results[i].returnData}`);
    return { label: p.label, gasUsed: BigInt(results[i].gasUsed) };
  });
  if (failures.length > 0) return { escrow, gas, reads: emptyReads(), failures };
  const values: Record<string, any> = {};
  reads.forEach((r, i) => {
    const res = results[planned.length + i];
    if (res.status !== "0x1") failures.push(`read ${r.functionName} fails in the simulation`);
    else values[r.key] = decodeFunctionResult({ abi: escrowAbi, functionName: r.functionName, data: res.returnData } as never);
  });
  if (failures.length > 0) return { escrow, gas, reads: emptyReads(), failures };
  const runtime = actions[0]?.kind === "deploy" ? results[0].returnData : ((await client.getCode({ address: escrow })) ?? "0x");
  const tokens = new Set<Address>();
  for (const r of results.slice(0, planned.length)) {
    for (const log of r.logs) {
      if (log.address.toLowerCase() !== escrow.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: veilstopEscrowAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        if (ev.eventName === "MarketUpdated") tokens.add((ev.args as { token: Address }).token);
      } catch {
        // other events
      }
    }
  }
  if (ctx.escrow) {
    const existing = await marketTokensFromLogs(client, escrow, ctx.escrowBlock ?? 0n);
    // A scan nobody answered must not read as "no outside market" (audit F11-06).
    if (existing === undefined) failures.push("the MarketUpdated scan of the existing escrow failed, the market set is unproven");
    for (const t of existing ?? []) tokens.add(t);
  }
  return { escrow, gas, reads: assemble(values, ctx.markets, codeMatches(ctx.build.deployedBytecode, ctx.build.immutables, runtime), [...tokens]), failures };
}

function emptyReads(): EscrowReads {
  return {
    codeMatchesBuild: false,
    owner: zeroAddress,
    pendingOwner: zeroAddress,
    agent: zeroAddress,
    pendingAgent: { agent: zeroAddress, readyAt: 0n },
    changeDelay: 0n,
    usdg: zeroAddress,
    paused: false,
    marketTokens: [],
    markets: {},
  };
}

/** Arbitrum NodeInterface: L1 gas a transaction would add. Undefined on a node without it (anvil). */
export async function l1Gas(client: PublicClient, to: Address, create: boolean, data: Hex): Promise<bigint | undefined> {
  const abi = parseAbi(["function gasEstimateL1Component(address to, bool contractCreation, bytes data) payable returns (uint64, uint256, uint256)"]);
  try {
    const { data: out } = await client.call({ to: "0x00000000000000000000000000000000000000C8", data: encodeFunctionData({ abi, functionName: "gasEstimateL1Component", args: [to, create, data] }) });
    if (!out || out === "0x") return undefined;
    const [gasForL1] = decodeFunctionResult({ abi, functionName: "gasEstimateL1Component", data: out });
    return BigInt(gasForL1);
  } catch {
    return undefined;
  }
}
