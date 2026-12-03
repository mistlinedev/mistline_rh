// Testnet price mirror: one pass per call, run every few minutes by a systemd timer on the VPS.
// For every market in the deployment file, copies the mainnet Chainlink answer to the testnet feed
// when mainnet has a fresh new round, and moves the testnet pool back to the feed price when it
// drifts. It signs with its own key, which is only the feeds' updater and the pool operator's owner,
// never the escrow owner. A failure on one market does not stop the others.
// Depends only on viem and two files in ../src, so the VPS needs no build.
//   node --experimental-strip-types --no-warnings scripts/mirror-price.ts           one pass
//   ... scripts/mirror-price.ts --dry      plan only, sends nothing
//   ... scripts/mirror-price.ts --setup    approve the pool operator to pull USDG and every stock token
// Env: MIRROR_PRIVATE_KEY, optional DEPLOYMENT_FILE, ROBINHOOD_TESTNET_RPC, ROBINHOOD_MAINNET_RPC,
// REALIGN_BPS (default 100).
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  maxUint256,
  parseAbi,
  parseUnits,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { MAINNET_TSLA_FEED, planMirror } from "../src/mirror.ts";
import { poolPrice, sqrtPriceX96 } from "../src/pool-math.ts";

const args = new Set(process.argv.slice(2));
const dry = args.has("--dry");
const setup = args.has("--setup");

const deploymentFile = process.env.DEPLOYMENT_FILE ?? new URL("../../deployments/robinhood-testnet.json", import.meta.url);
const d = JSON.parse(readFileSync(deploymentFile, "utf8"));
const key = process.env.MIRROR_PRIVATE_KEY;
if (!key) {
  console.error("MIRROR_PRIVATE_KEY is not set");
  process.exit(1);
}
const account = privateKeyToAccount(key as Hex);
const eth = { name: "Ether", symbol: "ETH", decimals: 18 } as const;
const testnet = defineChain({
  id: d.chainId,
  name: "Robinhood Chain testnet",
  nativeCurrency: eth,
  rpcUrls: { default: { http: [process.env.ROBINHOOD_TESTNET_RPC ?? "https://rpc.testnet.chain.robinhood.com"] } },
});
const mainnet = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: eth,
  rpcUrls: { default: { http: [process.env.ROBINHOOD_MAINNET_RPC ?? "https://rpc.mainnet.chain.robinhood.com"] } },
});
const transport = () => http(undefined, { retryCount: 3, timeout: 20_000 });
const pub = createPublicClient({ chain: testnet, transport: transport() });
const main = createPublicClient({ chain: mainnet, transport: transport() });
const wallet = createWalletClient({ account, chain: testnet, transport: transport() });

const feedAbi = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function setAnswer(int256 answer)",
  "function updater() view returns (address)",
  "function owner() view returns (address)",
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
]);
/** Largest move one push may make. A bigger one needs a person (npm run price -- ... --force). */
const MAX_PUSH_JUMP_BPS = 3_000n;

/** True when a mainnet feed description names `symbol`: "RHTSLA / USD", "Robinhood AMZN / USD". */
export function describesSymbol(description: string, symbol: string): boolean {
  return new RegExp(`(^|[^A-Z]|RH)${symbol} /`).test(description.toUpperCase());
}

/** Basis points between two prices, of the first. */
function jumpBps(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 10_000n;
  return ((to > from ? to - from : from - to) * 10_000n) / from;
}
const poolAbi = parseAbi(["function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)"]);
const operatorAbi = parseAbi([
  "function moveTo(address pool, uint160 targetSqrtPriceX96, uint256 maxIn) returns (int256 amount0, int256 amount1)",
  "function owner() view returns (address)",
]);
/** Most value one pool move may swap in, in whole USD. */
const MOVE_LIMIT_USD = 1_000n;

interface Market {
  token: Address;
  feed: Address;
  pool: Address;
  stockIsToken0: boolean;
  config: { maxStaleness: number };
  /** Mainnet Chainlink feed this market mirrors. TSLA predates the field. */
  mainnetFeed?: Address;
}
const markets = Object.entries(d.markets as Record<string, Market>);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function send(address: Address, abi: Abi, functionName: string, fnArgs: unknown[]): Promise<Hex> {
  const { request } = await pub.simulateContract({ account, address, abi, functionName, args: fnArgs } as never);
  const hash = await wallet.writeContract(request as never);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  return hash;
}

async function round(client: typeof pub | typeof main, feed: Address) {
  const r = await client.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" });
  return { answer: r[1], updatedAt: r[3] };
}

async function poolNow(m: Market): Promise<bigint> {
  const [sqrt] = await pub.readContract({ address: m.pool, abi: poolAbi, functionName: "slot0" });
  return poolPrice(sqrt, m.stockIsToken0);
}

if (setup) {
  for (const token of [d.usdg as Address, ...markets.map(([, m]) => m.token)]) {
    const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account.address, d.poolOperator] });
    if (allowance >= maxUint256 / 2n) {
      console.log(`${token} already approved`);
      continue;
    }
    console.log(`approve ${token}: ${await send(token, erc20Abi, "approve", [d.poolOperator, maxUint256])}`);
  }
  process.exit(0);
}

/** Most input one pool move may use: about MOVE_LIMIT_USD of the stock at the target price, or that many USDG. */
function moveLimit(stockIn: boolean, target8: bigint): bigint {
  return stockIn ? (MOVE_LIMIT_USD * 10n ** 8n * 10n ** 18n) / target8 : MOVE_LIMIT_USD * 10n ** 6n;
}

/** One pass for one market. Returns false when something needs attention. */
async function mirror(symbol: string, m: Market, operatorOwner: Address, gas: bigint): Promise<boolean> {
  const mainnetFeed = m.mainnetFeed ?? (symbol === "TSLA" ? MAINNET_TSLA_FEED : undefined);
  const log: Record<string, unknown> = { at: new Date().toISOString(), market: symbol, signer: account.address, dry };
  if (!mainnetFeed) {
    log.error = "no mainnetFeed in the deployment file";
    console.log(JSON.stringify(log));
    return false;
  }
  const [mainRound, testRound, pool, updater, feedOwner, mainDescription, mainDecimals, testDecimals] = await Promise.all([
    round(main, mainnetFeed),
    round(pub, m.feed),
    poolNow(m),
    pub.readContract({ address: m.feed, abi: feedAbi, functionName: "updater" }),
    pub.readContract({ address: m.feed, abi: feedAbi, functionName: "owner" }),
    main.readContract({ address: mainnetFeed, abi: feedAbi, functionName: "description" }),
    main.readContract({ address: mainnetFeed, abi: feedAbi, functionName: "decimals" }),
    pub.readContract({ address: m.feed, abi: feedAbi, functionName: "decimals" }),
  ]);
  // A wrong mainnetFeed in the deployment file would copy another stock's price into this market.
  if (!describesSymbol(mainDescription, symbol) || mainDecimals !== 8 || testDecimals !== 8) {
    log.error = `mainnet feed "${mainDescription}" (${mainDecimals} decimals) does not fit ${symbol} (testnet feed ${testDecimals} decimals)`;
    console.log(JSON.stringify(log));
    return false;
  }
  const plan = planMirror({
    mainnet: mainRound,
    testnet: testRound,
    now: BigInt(Math.floor(Date.now() / 1000)),
    maxStaleness: BigInt(m.config.maxStaleness),
    poolPrice: pool,
    realignBps: BigInt(process.env.REALIGN_BPS ?? "100"),
  });
  Object.assign(log, {
    reason: plan.reason,
    mainnet: formatUnits(mainRound.answer, 8),
    mainnetAgeS: Math.floor(Date.now() / 1000) - Number(mainRound.updatedAt),
    testnet: formatUnits(testRound.answer, 8),
    testnetAgeS: Math.floor(Date.now() / 1000) - Number(testRound.updatedAt),
    pool: formatUnits(pool, 8),
    gapBps: Number(plan.gapBps),
    pushFeed: plan.pushFeed,
    movePool: plan.movePool,
    eth: formatEther(gas),
  });
  let ok = true;
  if (gas < parseUnits("0.0002", 18)) log.warning = "mirror key is low on testnet ETH";

  const pushJump = jumpBps(testRound.answer, plan.target);
  if (plan.pushFeed && pushJump > MAX_PUSH_JUMP_BPS) {
    // One wrong print stays a peak for every open trailing stop, so a huge move waits for a person.
    log.feedError = `refused a ${Number(pushJump) / 100}% move, above ${Number(MAX_PUSH_JUMP_BPS) / 100}%. Check mainnet, then push with npm run price -- mainnet --market ${symbol} --force`;
    ok = false;
  } else if (plan.pushFeed) {
    if (!same(updater, account.address) && !same(feedOwner, account.address)) {
      log.feedError = `signer is not the feed updater (${updater})`;
      ok = false;
    } else if (!dry) {
      log.setAnswer = await send(m.feed, feedAbi as Abi, "setAnswer", [plan.target]);
    }
  }

  if (plan.movePool) {
    const [current] = await pub.readContract({ address: m.pool, abi: poolAbi, functionName: "slot0" });
    const target = sqrtPriceX96(plan.target, m.stockIsToken0);
    const zeroForOne = target < current;
    // The input token is token0 when the swap is zero for one.
    const stockIn = zeroForOne === m.stockIsToken0;
    const input = (stockIn ? m.token : d.usdg) as Address;
    const balance = await pub.readContract({ address: input, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
    const limit = moveLimit(stockIn, plan.target);
    const cap = balance < limit ? balance : limit;
    if (!same(operatorOwner, account.address)) {
      log.poolError = `signer is not the pool operator owner (${operatorOwner})`;
      ok = false;
    } else if (cap === 0n) {
      log.poolError = `no ${stockIn ? symbol : "USDG"} left to move the pool`;
      ok = false;
    } else if (!dry) {
      log.moveTo = await send(d.poolOperator, operatorAbi as Abi, "moveTo", [m.pool, target, cap]);
      log.poolAfter = formatUnits(await poolNow(m), 8);
    }
  }
  console.log(JSON.stringify(log));
  return ok;
}

const [operatorOwner, gas] = await Promise.all([
  pub.readContract({ address: d.poolOperator, abi: operatorAbi, functionName: "owner" }),
  pub.getBalance({ address: account.address }),
]);
let failed = false;
for (const [symbol, m] of markets) {
  try {
    if (!(await mirror(symbol, m, operatorOwner, gas))) failed = true;
  } catch (error) {
    failed = true;
    console.log(JSON.stringify({ at: new Date().toISOString(), market: symbol, error: String(error).split("\n")[0].slice(0, 300) }));
  }
}
process.exit(failed ? 1 : 0);
