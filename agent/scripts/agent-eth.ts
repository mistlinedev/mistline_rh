// The agent's Robinhood Chain address has no private key: MPC derives it from the agent contract
// account and ROBINHOOD_SIGNING_PATH. This script moves the agent's ETH out, for example when
// Mistline shuts down, and proves the control before any ETH is sent to the address. Two ways:
//
//   --via owner (default): the contract OWNER calls owner_withdraw_eth on the agent contract, which
//       builds a plain transfer itself (gas limit from the chain estimate, 21000 to 50000, no calldata) and asks MPC to sign it. This is the
//       mainnet path, where the contract account has no full access key left.
//   --via account: a full access key of the CONTRACT ACCOUNT asks the MPC contract directly. Only
//       works while such a key exists (testnet, or a contract built before owner_withdraw_eth).
//
//   npm run agent-eth -- prove [--network mainnet] [--contract <account>] [--via owner|account]
//       signs a transaction to the agent itself (1 wei with --via owner, 0 with --via account),
//       never broadcasts it, and checks that the recovered signer is the derived agent address
//   npm run agent-eth -- withdraw --to <0x address> [--amount <eth> | --all] [--network mainnet]
//       [--contract <account>] [--owner <account>] [--via owner|account] [--send]
//       without --send it only prints the plan
//
// Keys come from ~/.near-credentials/<network>/<account>.json. The contract id defaults to
// agentTee.contractId and the owner to agentTee.ownerId of deployments/robinhood-<network>.json.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { NEAR_NETWORKS, parseNearNetwork, robinhoodMainnet, robinhoodTestnet, type NearNetwork } from "@veilstop/shared";
import { chainAdapters, contracts, utils, type MPCSignature } from "chainsig.js";
import { Account, JsonRpcProvider, type KeyPairString } from "near-api-js";
import { createPublicClient, formatEther, getAddress, http, parseEther, recoverTransactionAddress, type Address, type Hex } from "viem";

import { ROBINHOOD_SIGNING_PATH } from "../src/config.ts";

const { toRSV, uint8ArrayToHex } = utils.cryptography;
const TGAS_300 = 300_000_000_000_000n;
/** Gas limit bounds of owner_withdraw_eth (audit F10-03): the contract refuses anything outside them. */
export const MIN_TRANSFER_GAS = 21_000n;
export const MAX_TRANSFER_GAS = 50_000n;

export interface AgentEthArgs {
  command: "prove" | "withdraw";
  network: NearNetwork;
  contract?: string;
  owner?: string;
  via: "owner" | "account";
  to?: Address;
  amount?: bigint;
  all: boolean;
  send: boolean;
}

export function parseAgentEthArgs(argv: string[]): AgentEthArgs {
  const [command, ...rest] = argv;
  if (command !== "prove" && command !== "withdraw") throw new Error("usage: agent-eth prove | withdraw --to <address> [--amount <eth> | --all] [--send]");
  const value = (flag: string) => {
    const i = rest.indexOf(flag);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const networkText = value("--network");
  // A broadcast must name its network, so a default can never send on the wrong chain (audit F10-05).
  if (command === "withdraw" && rest.includes("--send") && networkText === undefined) throw new Error("withdraw --send needs --network testnet or --network mainnet");
  const network = parseNearNetwork(networkText ?? "testnet");
  const amountText = value("--amount");
  const all = rest.includes("--all");
  const toText = value("--to");
  if (command === "withdraw") {
    if (!toText) throw new Error("withdraw needs --to <address>");
    if (all === (amountText !== undefined)) throw new Error("withdraw needs exactly one of --amount <eth> or --all");
  }
  const amount = amountText === undefined ? undefined : parseEther(amountText);
  if (amount !== undefined && amount <= 0n) throw new Error("--amount must be above 0");
  const via = value("--via") ?? "owner";
  if (via !== "owner" && via !== "account") throw new Error("--via must be owner or account");
  return {
    command,
    network,
    contract: value("--contract"),
    owner: value("--owner"),
    via,
    to: toText ? getAddress(toText) : undefined,
    amount,
    all,
    send: rest.includes("--send"),
  };
}

/** A prepared plain transfer, the fields owner_withdraw_eth hashes. */
export interface PlainTransfer {
  chainId: number;
  nonce: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gas: bigint;
  to: Address;
  value: bigint;
  data?: Hex;
}

/**
 * Arguments of owner_withdraw_eth for a prepared transfer. Refuses anything the contract would not
 * sign the same way (a gas limit outside its bounds, calldata), since the signature would then not match.
 */
export function ownerWithdrawEthArgs(tx: PlainTransfer): Record<string, string> {
  if (tx.gas < MIN_TRANSFER_GAS || tx.gas > MAX_TRANSFER_GAS) throw new Error(`owner_withdraw_eth signs a gas limit of ${MIN_TRANSFER_GAS} to ${MAX_TRANSFER_GAS} only, got ${tx.gas}`);
  if (tx.data !== undefined && tx.data !== "0x") throw new Error("owner_withdraw_eth signs plain transfers only, no calldata");
  if (tx.value <= 0n) throw new Error("owner_withdraw_eth needs a value above 0");
  return {
    chain_id: String(tx.chainId),
    nonce: String(tx.nonce),
    max_priority_fee_per_gas: String(tx.maxPriorityFeePerGas),
    max_fee_per_gas: String(tx.maxFeePerGas),
    gas_limit: String(tx.gas),
    to: getAddress(tx.to),
    value: String(tx.value),
  };
}

/**
 * Gas limit for the transfer from the chain's estimate (audit F10-03: on an Arbitrum Orbit chain it
 * includes the parent chain data part, 21915 for a plain transfer on chain 4663 on 2026-12-04), with
 * 10 percent headroom for that part moving before the send, refused above what the contract signs.
 */
export function transferGasLimit(estimate: bigint): bigint {
  if (estimate > MAX_TRANSFER_GAS) throw new Error(`the chain estimates ${estimate} gas for the transfer, above the ${MAX_TRANSFER_GAS} the contract signs`);
  const withHeadroom = (estimate * 11n) / 10n;
  const gas = withHeadroom > MAX_TRANSFER_GAS ? MAX_TRANSFER_GAS : withHeadroom;
  return gas < MIN_TRANSFER_GAS ? MIN_TRANSFER_GAS : gas;
}

/** Value to send: a fixed amount, or everything minus the fee of a plain transfer. */
export function withdrawValue(balance: bigint, fee: bigint, amount: bigint | undefined): bigint {
  const value = amount ?? balance - fee;
  if (value <= 0n) throw new Error(`nothing to withdraw: balance ${formatEther(balance)} ETH, fee ${formatEther(fee)} ETH`);
  if (value + fee > balance) throw new Error(`balance ${formatEther(balance)} ETH does not cover ${formatEther(value)} ETH plus the ${formatEther(fee)} ETH fee`);
  return value;
}

async function main() {
  const args = parseAgentEthArgs(process.argv.slice(2));
  const net = NEAR_NETWORKS[args.network];
  const chain = args.network === "mainnet" ? robinhoodMainnet : robinhoodTestnet;
  const deploymentFile = fileURLToPath(new URL(`../../deployments/robinhood-${args.network}.json`, import.meta.url));
  const deployment = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : undefined;
  const contractId = args.contract ?? deployment?.agentTee?.contractId;
  if (!contractId) throw new Error(`no --contract and no agentTee.contractId in ${deploymentFile}`);
  const signerId: string | undefined = args.via === "owner" ? (args.owner ?? deployment?.agentTee?.ownerId) : contractId;
  if (!signerId) throw new Error(`no --owner and no agentTee.ownerId in ${deploymentFile}`);
  const credsFile = join(homedir(), ".near-credentials", net.credentialsDir, `${signerId}.json`);
  if (!existsSync(credsFile)) throw new Error(`no key for ${signerId} in ${credsFile}`);
  const key = JSON.parse(readFileSync(credsFile, "utf8")).private_key as KeyPairString;

  // Each network reads its own RPC variable, and the RPC must answer the chain of --network (audit F10-05).
  const rpc = (args.network === "mainnet" ? process.env.ROBINHOOD_MAINNET_RPC : process.env.ROBINHOOD_RPC_URL) ?? chain.rpcUrls.default.http[0];
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const rpcChainId = await publicClient.getChainId();
  if (rpcChainId !== chain.id) throw new Error(`the Robinhood Chain RPC answers chain ${rpcChainId}, --network ${args.network} is chain ${chain.id}`);
  const mpc = new contracts.ChainSignatureContract({ networkId: args.network, contractId: net.mpcContractId, fallbackRpcUrls: [...net.rpcUrls] });
  const evm = new chainAdapters.evm.EVM({ publicClient: publicClient as never, contract: mpc });
  const { address } = await evm.deriveAddressAndPublicKey(contractId, ROBINHOOD_SIGNING_PATH);
  const agent = getAddress(address);
  const balance = await publicClient.getBalance({ address: agent });
  console.log(`${args.network}: contract ${contractId}, MPC ${net.mpcContractId}, agent ${agent}, balance ${formatEther(balance)} ETH (chain ${chain.id})`);

  const gasPrice = await publicClient.getGasPrice();
  const to: Address = args.command === "withdraw" ? args.to! : agent;
  // The chain must accept the transfer: its gas estimate sets the gas limit, so a proof also shows the
  // transaction would be valid, not only that the signer matches (audit F10-03).
  const estimate = await publicClient.estimateGas({ account: agent, to, value: 1n });
  const gas = transferGasLimit(estimate);
  console.log(`gas: chain estimate ${estimate}, signed limit ${gas}`);
  // A proof signs 1 wei with a zero fee, so the signed transaction can never be mined by whoever reads
  // it from the public NEAR call (audit F10-04). owner_withdraw_eth refuses a zero value.
  let maxFee = 0n;
  let value = args.via === "owner" ? 1n : 0n;
  if (args.command === "withdraw") {
    maxFee = gasPrice * 2n;
    value = withdrawValue(balance, gas * maxFee, args.all ? undefined : args.amount);
    console.log(`plan: send ${formatEther(value)} ETH to ${to}, max fee ${formatEther(gas * maxFee)} ETH`);
    if (!args.send) return console.log("dry run, add --send to sign and broadcast");
  }

  const { transaction, hashesToSign } = await evm.prepareTransactionForSigning({
    from: agent,
    to,
    value,
    gas,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: 0n,
  } as never);
  const account = new Account(signerId, new JsonRpcProvider({ url: net.rpcUrls[0] }), key);
  console.log(`signing via ${args.via === "owner" ? `owner ${signerId} -> ${contractId}.owner_withdraw_eth` : `contract account ${contractId} -> ${net.mpcContractId}.sign`}`);
  const signature =
    args.via === "owner"
      ? await account.callFunction({
          contractId,
          methodName: "owner_withdraw_eth",
          args: ownerWithdrawEthArgs(transaction as unknown as PlainTransfer),
          gas: TGAS_300,
          deposit: 1n,
        })
      : await account.callFunction({
          contractId: net.mpcContractId,
          methodName: "sign",
          args: { request: { payload_v2: { Ecdsa: uint8ArrayToHex(hashesToSign[0]) }, path: ROBINHOOD_SIGNING_PATH, domain_id: 0 } },
          gas: TGAS_300,
          deposit: 1n,
        });
  const signed = evm.finalizeTransactionSigning({ transaction, rsvSignatures: [toRSV(signature as MPCSignature)] }) as Hex;
  const signer = await recoverTransactionAddress({ serializedTransaction: signed as never });
  console.log(`MPC signed as ${signer}: ${signer === agent ? "MATCHES the agent address" : "DOES NOT MATCH"}`);
  if (signer !== agent) process.exit(1);
  if (args.command === "prove") return console.log("proof only, zero fee so it can never be mined, not broadcast");

  const hash = await publicClient.sendRawTransaction({ serializedTransaction: signed });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  const after = await publicClient.getBalance({ address: agent });
  console.log(`tx ${hash} ${receipt.status}, agent ${formatEther(balance)} -> ${formatEther(after)} ETH`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
