// Moves the testnet escrow to a new agent address and gives that address gas money. Used when the agent
// moves to a new agent contract (local mode to TEE), because the address is derived from it. The escrow
// makes an agent change wait its changeDelay: the first run queues the change, a run after the wait
// applies it. With --wait the script sleeps through the delay and applies in one go. A queued change
// lapses CHANGE_GRACE_PERIOD after it is ready, and a run after that queues it again.
//   npm run set-agent -- <agent evm address> [eth amount, default 0.002] [--wait]
//   npm run set-agent -- --cancel
import { setTimeout as sleep } from "node:timers/promises";
import { getAddress, isAddress, parseEther, type Abi, type Address, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { deployerWallet, loadDeployment, publicClient, readDeploymentDraft, writeDeploymentDraft } from "../src/env.ts";

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
const [address, eth = "0.002"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const wait = flags.includes("--wait");
const cancel = flags.includes("--cancel");
if (!cancel && (!address || !isAddress(address))) {
  console.error("usage: npm run set-agent -- <agent evm address> [eth] [--wait]   or   npm run set-agent -- --cancel");
  process.exit(1);
}
const d = await loadDeployment();
const wallet = deployerWallet();

/** Gas for applyAgent when it is sent without a simulation (about 40k used on testnet). */
const APPLY_GAS = 150_000n;

/**
 * Simulates and sends one owner call. With `unsimulated`, a simulation that fails is skipped and the
 * call is sent with that gas limit instead: Robinhood Chain only makes blocks when transactions arrive,
 * so on a quiet testnet the latest block can predate readyAt while the next block will not.
 */
async function send(functionName: string, args: unknown[], label: string, unsimulated?: bigint) {
  let hash: Hex;
  try {
    const { request } = await publicClient.simulateContract({ account: wallet.account, address: d.escrow, abi: veilstopEscrowAbi as Abi, functionName, args } as never);
    hash = await wallet.writeContract(request as never);
  } catch (error) {
    if (unsimulated === undefined) throw error;
    console.log(`${label}: the simulation failed on the latest block (${String(error).split("\n")[0].slice(0, 120)}), sending with a ${unsimulated} gas limit`);
    hash = await wallet.writeContract({ address: d.escrow, abi: veilstopEscrowAbi as Abi, functionName, args, gas: unsimulated } as never);
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
  console.log(`${label}: ${hash}`);
}
/** The later of the latest block's time and this machine's clock, since a quiet chain makes no blocks. */
const chainNow = async () => {
  const block = (await publicClient.getBlock()).timestamp;
  const wall = BigInt(Math.floor(Date.now() / 1000));
  return block > wall ? block : wall;
};
const pendingAgent = () => publicClient.readContract({ address: d.escrow, abi: veilstopEscrowAbi, functionName: "getPendingAgent" });
const activeAgent = () => publicClient.readContract({ address: d.escrow, abi: veilstopEscrowAbi, functionName: "agent" });
const utc = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

if (cancel) {
  const pending = await pendingAgent();
  if (pending.readyAt === 0n) console.log("no agent change is queued");
  else await send("cancelAgentChange", [], `cancelAgentChange ${pending.agent}`);
  process.exit(0);
}

const agent: Address = getAddress(address);
if ((await activeAgent()) !== agent) {
  const grace = await publicClient.readContract({ address: d.escrow, abi: veilstopEscrowAbi, functionName: "CHANGE_GRACE_PERIOD" });
  let pending = await pendingAgent();
  const lapsed = pending.readyAt !== 0n && (await chainNow()) > pending.readyAt + grace;
  if (pending.readyAt === 0n || getAddress(pending.agent) !== agent || lapsed) {
    await send("queueAgent", [agent], `queueAgent ${agent}`);
    pending = await pendingAgent();
  }
  let now = await chainNow();
  if (now <= pending.readyAt && wait) {
    console.log(`waiting ${pending.readyAt - now + 1n} s for the escrow's change delay (ready after ${utc(pending.readyAt)})`);
    while ((now = await chainNow()) <= pending.readyAt) await sleep(Math.min(30_000, Number(pending.readyAt - now + 2n) * 1000));
  }
  if (now > pending.readyAt) await send("applyAgent", [], `applyAgent ${agent}`, APPLY_GAS);
  else console.log(`queued, it can be applied after ${utc(pending.readyAt)}. Run this again then, or add --wait.`);
}

const balance = await publicClient.getBalance({ address: agent });
if (balance < parseEther(eth)) {
  const hash = await wallet.sendTransaction({ to: agent, value: parseEther(eth) - balance });
  await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  console.log(`funded ${agent}: ${hash}`);
}
const active = await activeAgent();
if (active === agent) {
  const draft = await readDeploymentDraft();
  draft.agent = agent;
  await writeDeploymentDraft(draft);
}
console.log(`escrow agent is ${active}${active === agent ? "" : `, ${agent} is queued`}`);
