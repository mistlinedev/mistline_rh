// Pushes a price to one market's testnet feed and moves its testnet pool to the same price, the way
// the real feed and pool move together on mainnet. `--market` is required once the deployment has
// more than one market. A price more than 5 percent from the feed's current answer needs `--force`,
// since one wrong high print stays a peak for every open trailing stop on that market.
//   npm run price -- mainnet --market TSLA         mirror the live mainnet Chainlink answer
//   npm run price -- 372.5 --market TSLA           set a price in USD
//   npm run price -- 372.5 --market TSLA --no-pool move only the feed
//   npm run price -- 300 --market AMZN --force     a move above 5 percent
import { erc20Abi, formatUnits, parseUnits, type Abi, type Address } from "viem";
import { mainnetAddresses, veilstopEscrowAbi } from "@veilstop/shared";

import { artifact } from "../src/artifacts.ts";
import { deployerWallet, loadDeployment, mainnetClient, publicClient } from "../src/env.ts";
import { jumpBps, marketArg, pickMarket, resolveSymbol } from "../src/market-arg.ts";
import { deviationBps, poolPrice, sqrtPriceX96 } from "../src/pool-math.ts";

const MAX_JUMP_BPS = 500n;
const parsed = marketArg(process.argv.slice(2));
const [arg, ...rest] = parsed.args;
const flags = new Set(rest);
const flag = flags.has("--no-pool") ? "--no-pool" : undefined;
if (!arg) {
  console.error("usage: npm run price -- <mainnet|usd> --market <symbol> [--no-pool] [--force]");
  process.exit(1);
}
const d = await loadDeployment();
const symbol = resolveSymbol(d.markets, parsed.symbol);
const m = pickMarket(d.markets, symbol);
const mainnetFeed = m.mainnetFeed ?? (symbol === "TSLA" ? mainnetAddresses.markets.TSLA.feed : undefined);
const wallet = deployerWallet();
const feedAbi = artifact("TestnetPriceFeed.sol", "TestnetPriceFeed").abi;
const poolAbi = artifact("UniswapV3Pool.sol", "UniswapV3Pool").abi;
const operatorAbi = artifact("TestnetPoolOperator.sol", "TestnetPoolOperator").abi;

let price: bigint;
if (arg === "mainnet") {
  if (!mainnetFeed) throw new Error(`no mainnetFeed recorded for ${symbol}`);
  const round = (await mainnetClient.readContract({ address: mainnetFeed, abi: feedAbi, functionName: "latestRoundData" })) as readonly bigint[];
  price = round[1];
} else {
  price = parseUnits(arg, 8);
}

async function send(address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const { request } = await publicClient.simulateContract({ account: wallet.account, address, abi, functionName, args } as never);
  const hash = await wallet.writeContract(request as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  console.log(`  ${functionName}: ${hash}`);
}

const [, currentAnswer] = (await publicClient.readContract({ address: m.feed, abi: feedAbi, functionName: "latestRoundData" })) as readonly bigint[];
const jump = jumpBps(currentAnswer, price);
console.log(`${symbol}: feed now ${formatUnits(currentAnswer, 8)} USD, new ${formatUnits(price, 8)} USD (${Number(jump) / 100}% move)`);
if (jump > MAX_JUMP_BPS && !flags.has("--force")) {
  console.error(`Refused: a ${Number(jump) / 100}% move is above ${Number(MAX_JUMP_BPS) / 100}%. Check the symbol and the price, then add --force.`);
  process.exit(1);
}
await send(m.feed, feedAbi, "setAnswer", [price]);
console.log(`${symbol} feed set to ${formatUnits(price, 8)} USD`);

// Since 2026-11-27 the pool operator belongs to the price mirror key on the VPS
// (scripts/mirror-price.ts), so the deployer can still set the feed as its owner but can only
// move the pool if the operator is handed back. While mainnet is fresh the mirror also writes the
// mainnet price back within 5 minutes, so stop its timer for a manual price test:
//   ssh vps 'systemctl --user stop mistline-mirror.timer'   (start it again afterwards)
const operatorOwner = d.poolOperator
  ? ((await publicClient.readContract({ address: d.poolOperator, abi: operatorAbi, functionName: "owner" })) as Address)
  : undefined;
const ownsOperator = operatorOwner?.toLowerCase() === wallet.account.address.toLowerCase();
if (flag !== "--no-pool" && d.poolOperator && !ownsOperator) {
  console.log(`Pool not moved: the operator belongs to ${operatorOwner} (the price mirror), which realigns it within 5 minutes`);
}
if (flag !== "--no-pool" && d.poolOperator && ownsOperator) {
  const [current] = (await publicClient.readContract({ address: m.pool, abi: poolAbi, functionName: "slot0" })) as readonly [bigint];
  const target = sqrtPriceX96(price, m.stockIsToken0);
  const zeroForOne = target < current;
  // The input token is token0 when the swap is zero for one.
  const stockIn = zeroForOne === m.stockIsToken0;
  const inputToken = stockIn ? m.token : d.usdg;
  const balance = await publicClient.readContract({ address: inputToken, abi: erc20Abi, functionName: "balanceOf", args: [wallet.account.address] });
  const cap = stockIn ? (balance < parseUnits("2", 18) ? balance : parseUnits("2", 18)) : (balance < parseUnits("1000000", 6) ? balance : parseUnits("1000000", 6));
  if (target !== current) await send(d.poolOperator, operatorAbi, "moveTo", [m.pool, target, cap]);
}

const [sqrtAfter] = (await publicClient.readContract({ address: m.pool, abi: poolAbi, functionName: "slot0" })) as readonly [bigint];
const pool = poolPrice(sqrtAfter, m.stockIsToken0);
const status = await publicClient.readContract({ address: d.escrow, abi: veilstopEscrowAbi, functionName: "marketStatus", args: [m.token] });
console.log(`Pool ${formatUnits(pool, 8)} USD, deviation ${deviationBps(pool, price)} bps, within band ${status.withinBand}, fresh ${status.fresh}`);
