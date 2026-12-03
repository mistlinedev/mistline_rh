// Deploys Veilstop on Robinhood Chain testnet with its stand-ins: testnet USDG, a Uniswap v3 factory,
// the escrow, and per market a price feed mirrored from the mainnet Chainlink feed and a stock/USDG
// pool. Each step is recorded in deployments/robinhood-testnet.json, so a rerun resumes where a
// failed run stopped, and adding a market to MARKETS only runs that market's steps.
//   npm run deploy:testnet
import { erc20Abi, formatUnits, maxUint256, parseUnits, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { mainnetAddresses, veilstopEscrowAbi } from "@veilstop/shared";

import { artifact } from "../src/artifacts.ts";
import { agentEvmAddress, deployerWallet, mainnetClient, publicClient, readDeploymentDraft, writeDeploymentDraft } from "../src/env.ts";
import { layout, liquidityForAmount0, liquidityForAmount1, sqrtPriceX96 } from "../src/pool-math.ts";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const FEE = 3000;
const SPACING = 60;

interface MarketSpec {
  symbol: string;
  /** Faucet test token on Robinhood Chain testnet (creator 0x2DD5b0Ea7c29006bA9450B9a4f3ADc234409e5Da). */
  token: Address;
  /** Mainnet Chainlink feed (Robinhood Chain, reference-data-directory feeds-robinhood-mainnet.json). */
  mainnetFeed: Address;
  /** Liquidity the pool is seeded with: USDG below the start price, stock above it, each `width` ticks wide. */
  seed: { usdg: string; stock: string; width: number };
  /** Sell caps in stock units. */
  sell: { maxOrder: string; maxOpen: string; minOrder: string };
  /** Buy caps in USDG. */
  buy: { maxOrder: string; maxOpen: string; minOrder: string };
}

// Testnet markets: the faucet's stock tokens that have a mainnet Chainlink feed to mirror (NFLX has none).
// TSLA keeps the values it was deployed with. The later markets have a narrow two-sided seed (5,000
// USDG and 15 tokens, about 10 percent each side), so their per-order caps are what that seed fills
// at the ticket's default 1 percent slippage (review V6-09), and the open caps about four orders.
// A market stays closed to new orders until its caps are set. minOrder keeps dust orders from costing
// the agent a signed fill each (audit F-01). Changed caps are written again on the next run.
const MARKETS: MarketSpec[] = [
  {
    symbol: "TSLA",
    token: "0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E",
    mainnetFeed: mainnetAddresses.markets.TSLA.feed,
    seed: { usdg: "2000000", stock: "1", width: 2220 },
    sell: { maxOrder: "5", maxOpen: "50", minOrder: "0.01" },
    buy: { maxOrder: "2000", maxOpen: "20000", minOrder: "5" },
  },
  {
    symbol: "AMZN",
    token: "0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02",
    mainnetFeed: "0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C",
    seed: { usdg: "5000", stock: "15", width: 960 },
    sell: { maxOrder: "2.5", maxOpen: "10", minOrder: "0.02" },
    buy: { maxOrder: "500", maxOpen: "2000", minOrder: "5" },
  },
  {
    symbol: "PLTR",
    token: "0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0",
    mainnetFeed: "0x820ABedFF239034956B7A9d2F0a331f9F075eB4c",
    seed: { usdg: "5000", stock: "15", width: 960 },
    sell: { maxOrder: "4", maxOpen: "16", minOrder: "0.03" },
    buy: { maxOrder: "350", maxOpen: "1400", minOrder: "5" },
  },
  {
    symbol: "AMD",
    token: "0x71178BAc73cBeb415514eB542a8995b82669778d",
    mainnetFeed: "0x943A29E7ae51A4798823ca9eEd2ed533B2A22C72",
    seed: { usdg: "5000", stock: "15", width: 960 },
    sell: { maxOrder: "1.5", maxOpen: "6", minOrder: "0.01" },
    buy: { maxOrder: "900", maxOpen: "3600", minOrder: "5" },
  },
];
// Seconds a queued market or agent change waits (the escrow's changeDelay, fixed at deploy). Short on
// testnet so a change can be rehearsed in one sitting. Mainnet uses 48 hours.
const CHANGE_DELAY = 600n;
const MARKET = {
  maxStaleness: 6 * 3600,
  maxDeviationBps: 500,
  maxSlippageBps: 500,
  // Faucet tokens revert on oraclePaused(), so the check is off on testnet.
  checkOraclePaused: false,
} as const;

const wallet = deployerWallet();
const deployer = wallet.account.address;
const draft = await readDeploymentDraft();
draft.network = "robinhood-testnet";
draft.chainId = publicClient.chain.id;
draft.deployer = deployer;
draft.multicall3 = MULTICALL3;
// The agent the escrow accepts is the truth once it exists: the environment can be behind a change
// set-agent made, and the deployment file goes into the agent image (review V6-07).
if (draft.escrow) {
  const onChain = (await publicClient.readContract({ address: draft.escrow, abi: veilstopEscrowAbi, functionName: "agent" })) as Address;
  if (onChain.toLowerCase() !== agentEvmAddress().toLowerCase()) {
    throw new Error(`the escrow's agent is ${onChain}, AGENT_EVM_ADDRESS is ${agentEvmAddress()}: fix the environment or finish the change with npm run set-agent`);
  }
  draft.agent = onChain;
} else {
  draft.agent = agentEvmAddress();
}
draft.markets ??= {};
const save = () => writeDeploymentDraft(draft);

async function confirm(hash: Hex, label: string) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
  console.log(`  ${label}: ${hash}`);
  return receipt;
}

async function deploy(file: string, name: string, args: unknown[]): Promise<{ address: Address; block: bigint }> {
  const { abi, bytecode } = artifact(file, name);
  const hash = await wallet.deployContract({ abi, bytecode, args } as never);
  const receipt = await confirm(hash, `deploy ${name}`);
  if (!receipt.contractAddress) throw new Error(`${name} has no contract address`);
  return { address: receipt.contractAddress, block: receipt.blockNumber };
}

async function write(address: Address, abi: Abi, functionName: string, args: unknown[], label: string) {
  const { request } = await publicClient.simulateContract({ account: wallet.account, address, abi, functionName, args } as never);
  return confirm(await wallet.writeContract(request as never), label);
}

async function approveOnce(token: Address, spender: Address, label: string) {
  const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [deployer, spender] });
  if (allowance < maxUint256 / 2n) await write(token, erc20Abi, "approve", [spender, maxUint256], label);
}

const feedAbi = artifact("TestnetPriceFeed.sol", "TestnetPriceFeed").abi;
const factoryAbi = artifact("UniswapV3Factory.sol", "UniswapV3Factory").abi;
const poolAbi = artifact("UniswapV3Pool.sol", "UniswapV3Pool").abi;
const operatorAbi = artifact("TestnetPoolOperator.sol", "TestnetPoolOperator").abi;
const usdgAbi = artifact("TestnetUSDG.sol", "TestnetUSDG").abi;

console.log(`Deployer ${deployer}, agent ${draft.agent}, chain ${draft.chainId}`);

// 1. Shared contracts: testnet USDG, the Uniswap v3 factory, the pool operator and the escrow.
if (!draft.usdg) {
  draft.usdg = (await deploy("TestnetUSDG.sol", "TestnetUSDG", [deployer])).address;
  await save();
}
if (!draft.uniswapV3Factory) {
  draft.uniswapV3Factory = (await deploy("UniswapV3Factory.sol", "UniswapV3Factory", [])).address;
  await save();
}
if (!draft.poolOperator) {
  draft.poolOperator = (await deploy("TestnetPoolOperator.sol", "TestnetPoolOperator", [deployer])).address;
  await save();
}
if (!draft.escrow) {
  const { address, block } = await deploy("VeilstopEscrow.sol", "VeilstopEscrow", [deployer, draft.usdg, draft.agent, CHANGE_DELAY]);
  draft.escrow = address;
  draft.escrowBlock = block.toString();
  await save();
}

/**
 * The operator that seeds liquidity from the deployer's balance. The shared pool operator moves to the
 * price mirror's key after the first seed, so later markets are seeded through a second one the
 * deployer keeps.
 */
async function seedOperator(): Promise<Address> {
  const owner = (await publicClient.readContract({ address: draft.poolOperator, abi: operatorAbi, functionName: "owner" })) as Address;
  if (owner.toLowerCase() === deployer.toLowerCase()) return draft.poolOperator;
  if (!draft.seedOperator) {
    draft.seedOperator = (await deploy("TestnetPoolOperator.sol", "TestnetPoolOperator", [deployer])).address;
    await save();
  }
  return draft.seedOperator;
}

/** The key that pushes prices to every testnet feed: the first feed's updater once the mirror runs. */
async function feedUpdater(): Promise<Address> {
  const first = Object.values(draft.markets as Record<string, { feed?: Address }>).find((m) => m.feed)?.feed;
  if (!first) return deployer;
  return (await publicClient.readContract({ address: first, abi: feedAbi, functionName: "updater" })) as Address;
}

const sideCaps = (side: { maxOrder: string; maxOpen: string; minOrder: string }, decimals: number) => ({
  maxOrder: parseUnits(side.maxOrder, decimals),
  maxOpen: parseUnits(side.maxOpen, decimals),
  minOrder: parseUnits(side.minOrder, decimals),
});
const sameCaps = (a: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint }, b: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint }) =>
  a.maxOrder === b.maxOrder && a.maxOpen === b.maxOpen && a.minOrder === b.minOrder;

// 2. Per market: feed, pool, liquidity, then the escrow market and its caps. A failure on one market
// is reported and the next market still runs.
const failed: string[] = [];
for (const spec of MARKETS) {
  try {
    await deployMarket(spec);
  } catch (error) {
    failed.push(spec.symbol);
    console.error(`  ${spec.symbol} failed: ${String(error).split("\n")[0]}`);
  }
}
console.log(`Escrow ${draft.escrow} at block ${draft.escrowBlock}`);
if (failed.length > 0) {
  console.error(`Markets that need another run: ${failed.join(", ")}`);
  process.exit(1);
}

async function deployMarket(spec: MarketSpec): Promise<void> {
  const market = (draft.markets[spec.symbol] ??= { symbol: spec.symbol, token: spec.token, fee: FEE });
  if (String(market.token).toLowerCase() !== spec.token.toLowerCase()) throw new Error(`${spec.symbol} token in the deployment file is ${market.token}, not ${spec.token}`);
  market.mainnetFeed = spec.mainnetFeed;
  console.log(`${spec.symbol}:`);

  if (!market.feed) {
    const [, mainnetAnswer] = (await mainnetClient.readContract({ address: spec.mainnetFeed, abi: feedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint];
    console.log(`  mainnet ${spec.symbol} feed ${formatUnits(mainnetAnswer, 8)} USD`);
    market.feed = (await deploy("TestnetPriceFeed.sol", "TestnetPriceFeed", [deployer, await feedUpdater(), `${spec.symbol} / USD (testnet mirror)`])).address;
    await save();
    // The owner may push too, so the start price goes in before the mirror's first pass.
    await write(market.feed, feedAbi, "setAnswer", [mainnetAnswer], "feed setAnswer");
  }

  if (!market.pool) {
    const getPool = () => publicClient.readContract({ address: draft.uniswapV3Factory, abi: factoryAbi, functionName: "getPool", args: [spec.token, draft.usdg, FEE] }) as Promise<Address>;
    let pool = await getPool();
    if (pool === zeroAddress) {
      await write(draft.uniswapV3Factory, factoryAbi, "createPool", [spec.token, draft.usdg, FEE], "createPool");
      pool = await getPool();
    }
    market.pool = pool;
    market.stockIsToken0 = spec.token.toLowerCase() < String(draft.usdg).toLowerCase();
    await save();
  }
  const [sqrtNow] = (await publicClient.readContract({ address: market.pool, abi: poolAbi, functionName: "slot0" })) as readonly [bigint, number];
  if (sqrtNow === 0n) {
    const [, answer] = (await publicClient.readContract({ address: market.feed, abi: feedAbi, functionName: "latestRoundData" })) as readonly [bigint, bigint];
    await write(market.pool, poolAbi, "initialize", [sqrtPriceX96(answer, market.stockIsToken0)], "pool initialize");
  }

  if (!market.liquiditySeeded) {
    const usdgSide = parseUnits(spec.seed.usdg, 6);
    const stockSide = parseUnits(spec.seed.stock, 18);
    const held = await publicClient.readContract({ address: spec.token, abi: erc20Abi, functionName: "balanceOf", args: [deployer] });
    if (held < (stockSide * 11n) / 10n) throw new Error(`the deployer holds ${formatUnits(held, 18)} ${spec.symbol}, the seed needs ${formatUnits((stockSide * 11n) / 10n, 18)}`);
    const operator = await seedOperator();
    await write(draft.usdg, usdgAbi, "mint", [deployer, usdgSide * 2n], "mint USDG");
    await approveOnce(draft.usdg, operator, "approve USDG");
    await approveOnce(spec.token, operator, `approve ${spec.symbol}`);

    const [, tick] = (await publicClient.readContract({ address: market.pool, abi: poolAbi, functionName: "slot0" })) as readonly [bigint, number];
    const { usdg, stock } = layout(Number(tick), SPACING, spec.seed.width, market.stockIsToken0);
    // USDG is token1 when the stock is token0 and the other way around.
    const usdgLiquidity = market.stockIsToken0 ? liquidityForAmount1(usdgSide, usdg) : liquidityForAmount0(usdgSide, usdg);
    const stockLiquidity = market.stockIsToken0 ? liquidityForAmount0(stockSide, stock) : liquidityForAmount1(stockSide, stock);
    const caps = (usdgCap: bigint, stockCap: bigint) => (market.stockIsToken0 ? [stockCap, usdgCap] : [usdgCap, stockCap]);
    await write(operator, operatorAbi, "addLiquidity", [market.pool, usdg.lower, usdg.upper, usdgLiquidity, ...caps((usdgSide * 11n) / 10n, 0n)], "add USDG-only liquidity");
    await write(operator, operatorAbi, "addLiquidity", [market.pool, stock.lower, stock.upper, stockLiquidity, ...caps(0n, (stockSide * 11n) / 10n)], `add ${spec.symbol}-only liquidity`);
    market.liquiditySeeded = true;
    market.ranges = { usdg, stock, tickAtSeed: Number(tick) };
    await save();
  }

  type ChainMarket = { enabled: boolean; feed: Address; maxStaleness: number; maxDeviationBps: number; maxSlippageBps: number; checkOraclePaused: boolean };
  const getMarket = async () => (await publicClient.readContract({ address: draft.escrow, abi: veilstopEscrowAbi, functionName: "getMarket", args: [spec.token] })) as ChainMarket;
  let current = await getMarket();
  if (current.feed === zeroAddress) {
    await write(draft.escrow, veilstopEscrowAbi as Abi, "setMarket", [spec.token, { feed: market.feed, pool: market.pool, ...MARKET }], `setMarket ${spec.symbol}`);
    current = await getMarket();
  } else if (!current.enabled) {
    console.log(`  ${spec.symbol} is disabled on the escrow, left as it is (enableMarket turns it back on)`);
  }
  // What the chain holds, not the constants: the mirror reads maxStaleness from this file.
  market.config = {
    maxStaleness: Number(current.maxStaleness),
    maxDeviationBps: Number(current.maxDeviationBps),
    maxSlippageBps: Number(current.maxSlippageBps),
    checkOraclePaused: current.checkOraclePaused,
  };
  await save();

  const sell = sideCaps(spec.sell, 18);
  const buy = sideCaps(spec.buy, 6);
  type ChainCaps = { sell: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint }; buy: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint } };
  const getCaps = async () => (await publicClient.readContract({ address: draft.escrow, abi: veilstopEscrowAbi, functionName: "getCaps", args: [spec.token] })) as ChainCaps;
  let caps = await getCaps();
  if (!sameCaps(caps.sell, sell) || !sameCaps(caps.buy, buy)) {
    await write(draft.escrow, veilstopEscrowAbi as Abi, "setCaps", [spec.token, sell, buy], `setCaps ${spec.symbol}`);
    caps = await getCaps();
  }
  const text = (s: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint }) => ({ maxOrder: s.maxOrder.toString(), maxOpen: s.maxOpen.toString(), minOrder: s.minOrder.toString() });
  market.caps = { sell: text(caps.sell), buy: text(caps.buy) };
  await save();

  const status = (await publicClient.readContract({ address: draft.escrow, abi: veilstopEscrowAbi, functionName: "marketStatus", args: [spec.token] })) as {
    enabled: boolean;
    fresh: boolean;
    withinBand: boolean;
    feedPrice: bigint;
    poolPrice: bigint;
  };
  console.log(`  enabled ${status.enabled}, fresh ${status.fresh}, within band ${status.withinBand}, feed ${formatUnits(status.feedPrice, 8)}, pool ${formatUnits(status.poolPrice, 8)}`);
}
