// Creates an encrypted Veilstop order on testnet the way the web app will: fetch the agent's
// order key from the NEAR agent contract, seal each leg in this process, upload the ciphertext,
// then escrow the tokens behind the commitments. The trigger never leaves this process in the
// clear, and this script does not print it.
//   npm run order -- stop <trigger usd> <amount> [slippage bps]
//   npm run order -- tp <trigger usd> <amount> [slippage bps]
//   npm run order -- bracket <stop usd> <take-profit usd> <amount> [slippage bps]
//   npm run order -- trail <trail percent> <amount> [slippage bps]
//   npm run order -- trailfloor <stop usd> <trail percent> <amount> [slippage bps]   (stop-loss floor plus trailing stop)
//   npm run order -- buydip <trigger usd> <usdg amount> [slippage bps]       (buys at or below the trigger)
//   npm run order -- buybreakout <trigger usd> <usdg amount> [slippage bps]  (buys at or above the trigger)
// Every form takes `--market <symbol>`, required once the deployment has more than one market, for example `--market AMZN`.
import { erc20Abi, parseEventLogs, parseUnits, type Hex } from "viem";
import {
  importPublicKey,
  KIND_BUY_LIMIT,
  KIND_BUY_STOP,
  KIND_STOP_LOSS,
  KIND_TAKE_PROFIT,
  KIND_TRAILING_STOP,
  randomSalt,
  sealOrder,
  veilstopEscrowAbi,
  type OrderParams,
} from "@veilstop/shared";

import { agentOrderPublicKey, deployerWallet, loadDeployment, orderStore, publicClient } from "../src/env.ts";
import { marketArg, pickMarket, resolveSymbol } from "../src/market-arg.ts";

const { symbol: symbolArg, args } = marketArg(process.argv.slice(2));
const [kind, ...rest] = args;
const usage =
  "usage: npm run order -- stop|tp <trigger> <amount> [slippage] | bracket <stop> <tp> <amount> [slippage] | trail <percent> <amount> [slippage] | trailfloor <stop> <percent> <amount> [slippage] | buydip|buybreakout <trigger> <usdg> [slippage]";
/** Trail percent such as "5" or "2.5" to basis points. */
const trailBps = (text: string | undefined) => Math.round(Number(text ?? "0") * 100);
let legs: OrderParams[];
let amountText: string | undefined;
let slippage: number;
if (kind === "stop" || kind === "tp") {
  slippage = Number(rest[2] ?? "100");
  legs = [{ kind: kind === "stop" ? KIND_STOP_LOSS : KIND_TAKE_PROFIT, triggerPrice: parseUnits(rest[0] ?? "0", 8), slippageBps: slippage, trailBps: 0 }];
  amountText = rest[1];
} else if (kind === "bracket") {
  slippage = Number(rest[3] ?? "100");
  legs = [
    { kind: KIND_STOP_LOSS, triggerPrice: parseUnits(rest[0] ?? "0", 8), slippageBps: slippage, trailBps: 0 },
    { kind: KIND_TAKE_PROFIT, triggerPrice: parseUnits(rest[1] ?? "0", 8), slippageBps: slippage, trailBps: 0 },
  ];
  amountText = rest[2];
} else if (kind === "trail") {
  slippage = Number(rest[2] ?? "100");
  legs = [{ kind: KIND_TRAILING_STOP, triggerPrice: 0n, slippageBps: slippage, trailBps: trailBps(rest[0]) }];
  amountText = rest[1];
} else if (kind === "trailfloor") {
  slippage = Number(rest[3] ?? "100");
  legs = [
    { kind: KIND_STOP_LOSS, triggerPrice: parseUnits(rest[0] ?? "0", 8), slippageBps: slippage, trailBps: 0 },
    { kind: KIND_TRAILING_STOP, triggerPrice: 0n, slippageBps: slippage, trailBps: trailBps(rest[1]) },
  ];
  amountText = rest[2];
} else if (kind === "buydip" || kind === "buybreakout") {
  slippage = Number(rest[2] ?? "100");
  legs = [{ kind: kind === "buydip" ? KIND_BUY_LIMIT : KIND_BUY_STOP, triggerPrice: parseUnits(rest[0] ?? "0", 8), slippageBps: slippage, trailBps: 0 }];
  amountText = rest[1];
} else {
  console.error(usage);
  process.exit(1);
}
if (!amountText) {
  console.error(usage);
  process.exit(1);
}

const d = await loadDeployment();
const symbol = resolveSymbol(d.markets, symbolArg);
const m = pickMarket(d.markets, symbol);
const wallet = deployerWallet();
const owner = wallet.account.address;
const buy = kind === "buydip" || kind === "buybreakout";
const asset = buy ? d.usdg : m.token;
const amount = parseUnits(amountText, buy ? 6 : 18);
const block = await publicClient.getBlock();
const expiry = block.timestamp + 7n * 86_400n;
const ctx = { chainId: d.chainId, escrow: d.escrow, owner, token: m.token, amount, expiry };

const orderKey = await agentOrderPublicKey();
const agentKey = await importPublicKey(orderKey.publicKey);
const { store, label } = orderStore();
const commitments: Hex[] = [];
for (const params of legs) {
  const { commitment, envelope } = await sealOrder(agentKey, ctx, params, randomSalt(), orderKey.version);
  await store.put({ chainId: d.chainId, escrow: d.escrow, owner, commitment, envelope });
  commitments.push(commitment);
}
console.log(`Uploaded ${commitments.length} ciphertext(s) to ${label}`);

async function confirm(hash: Hex, label: string) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
  console.log(`  ${label}: ${hash}`);
  return receipt;
}

await confirm(await wallet.writeContract({ address: asset, abi: erc20Abi, functionName: "approve", args: [d.escrow, amount] }), "approve");
const { request } = buy
  ? await publicClient.simulateContract({ account: wallet.account, address: d.escrow, abi: veilstopEscrowAbi, functionName: "createBuyOrder", args: [m.token, amount, commitments[0], expiry] })
  : commitments.length === 1
    ? await publicClient.simulateContract({ account: wallet.account, address: d.escrow, abi: veilstopEscrowAbi, functionName: "createOrder", args: [m.token, amount, commitments[0], expiry] })
    : await publicClient.simulateContract({ account: wallet.account, address: d.escrow, abi: veilstopEscrowAbi, functionName: "createBracket", args: [m.token, amount, commitments[0], commitments[1], expiry] });
const receipt = await confirm(await wallet.writeContract(request as never), buy ? "createBuyOrder" : commitments.length === 1 ? "createOrder" : "createBracket");
const [created] = parseEventLogs({ abi: veilstopEscrowAbi, eventName: "OrderCreated", logs: receipt.logs });
console.log(`Order ${created.args.orderId} created, ${amountText} ${buy ? `USDG to spend on ${symbol}` : symbol}, commitments ${commitments.join(", ")}`);
console.log(`${publicClient.chain.blockExplorers?.default.url}/tx/${receipt.transactionHash}`);
