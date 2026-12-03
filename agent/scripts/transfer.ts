// Moves testnet ETH or an ERC-20 out of the agent's Robinhood Chain address, signed through the
// agent contract and NEAR MPC. Used once to hand the faucet TSLA and some gas money to the testnet
// deployer, because the agent address should hold no user assets.
//   npm run transfer -- <to> eth <amount>
//   npm run transfer -- <to> <token address> <amount>
import { encodeFunctionData, erc20Abi, formatEther, isAddress, parseEther, parseUnits, type Address } from "viem";

import { createAgent, createFunding, ensureRegistered } from "../src/agent.ts";
import { agentEvmAddress, publicClient, signAndSend } from "../src/evm.ts";

const [to, asset, amount] = process.argv.slice(2);
if (!to || !isAddress(to) || !asset || !amount) {
  console.error("usage: npm run transfer -- <to> <eth|token address> <amount>");
  process.exit(1);
}

const agent = await createAgent();
await ensureRegistered(agent, createFunding(agent));
const from = await agentEvmAddress();

let hash;
if (asset === "eth") {
  hash = await signAndSend(agent, { from, to: to as Address, value: parseEther(amount) });
} else {
  if (!isAddress(asset)) throw new Error("token must be an address");
  const decimals = await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "decimals" });
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as Address, parseUnits(amount, decimals)] });
  hash = await signAndSend(agent, { from, to: asset, data });
}
const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
console.log(`${receipt.status} ${publicClient.chain.blockExplorers?.default.url}/tx/${hash}`);
console.log(`agent balance now ${formatEther(await publicClient.getBalance({ address: from }))} ETH`);
