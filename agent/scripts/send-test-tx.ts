// Stage 2 exit check, in two steps:
// 1. The NEAR MPC network signs a test hash through the agent contract, and the recovered signer
//    must equal the agent's derived Robinhood Chain address. Needs no ETH.
// 2. With testnet ETH on that address, one zero-value transaction to itself is signed the same way
//    and broadcast.
import { type MPCSignature, utils } from "chainsig.js";
import { formatEther, keccak256, recoverAddress, stringToBytes } from "viem";

import { createAgent, createFunding, ensureRegistered } from "../src/agent.ts";
import { agentEvmAddress, publicClient, signAndSend } from "../src/evm.ts";

const agent = await createAgent();
await ensureRegistered(agent, createFunding(agent));
const from = await agentEvmAddress();

const testHash = keccak256(stringToBytes(`veilstop signer check ${new Date().toISOString()}`));
const signature = (await agent.call({
  methodName: "request_signature",
  args: { payload: testHash.slice(2) },
  gas: 300_000_000_000_000n,
  deposit: "0",
})) as MPCSignature;
const rsv = utils.cryptography.toRSV(signature);
const recovered = await recoverAddress({
  hash: testHash,
  signature: { r: `0x${rsv.r}`, s: `0x${rsv.s}`, yParity: rsv.v - 27 },
});
console.log(`MPC signature recovers to ${recovered}, derived address ${from}, match ${recovered === from}`);
if (recovered !== from) process.exit(1);

const balance = await publicClient.getBalance({ address: from });
console.log(`balance ${formatEther(balance)} ETH on chain ${publicClient.chain.id}`);
if (balance === 0n) {
  console.log(`Fund ${from} with testnet ETH from https://faucet.testnet.chain.robinhood.com, then rerun.`);
  process.exit(2);
}

const hash = await signAndSend(agent, { from, to: from, value: 0n });
console.log(`sent ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
console.log(`status ${receipt.status} in block ${receipt.blockNumber}, gas used ${receipt.gasUsed}`);
console.log(`${publicClient.chain.blockExplorers?.default.url}/tx/${hash}`);
