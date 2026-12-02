import { chainAdapters, contracts, utils, type MPCSignature } from "chainsig.js";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { robinhoodTestnet } from "@veilstop/shared";

import { config, ROBINHOOD_SIGNING_PATH } from "./config.ts";

const { toRSV, uint8ArrayToHex } = utils.cryptography;

export const publicClient = createPublicClient({
  chain: robinhoodTestnet,
  transport: http(config.robinhoodRpcUrl),
});

const mpcContract = new contracts.ChainSignatureContract({
  networkId: config.nearNetwork,
  contractId: config.mpcContractId,
  fallbackRpcUrls: config.nearRpcUrls,
});

// chainsig.js bundles its own viem types, so the client is passed untyped.
export const evm = new chainAdapters.evm.EVM({ publicClient: publicClient as never, contract: mpcContract });

/** The agent's Robinhood Chain address, derived from the agent contract account and the fixed path. */
export async function agentEvmAddress(): Promise<Address> {
  const { address } = await evm.deriveAddressAndPublicKey(config.agentContractId, ROBINHOOD_SIGNING_PATH);
  return address as Address;
}

/** Anything that can call the agent contract as the registered agent (a ShadeClient). */
export interface AgentCaller {
  call(params: { methodName: string; args: Record<string, unknown>; gas?: bigint; deposit?: string }): Promise<unknown>;
}

/**
 * Signs an EVM transaction through the agent contract and MPC and returns it serialized, unsent.
 * Only the transaction hash reaches NEAR.
 */
export async function signTx(
  agent: AgentCaller,
  request: { from: Address; to: Address; value?: bigint; data?: Hex; nonce?: number; gas?: bigint },
): Promise<Hex> {
  const { transaction, hashesToSign } = await evm.prepareTransactionForSigning({
    from: request.from,
    to: request.to,
    value: request.value ?? 0n,
    data: request.data ?? "0x",
    ...(request.nonce === undefined ? {} : { nonce: request.nonce }),
    ...(request.gas === undefined ? {} : { gas: request.gas }),
  });
  const signature = await agent.call({
    methodName: "request_signature",
    args: { payload: uint8ArrayToHex(hashesToSign[0]) },
    gas: 300_000_000_000_000n,
    deposit: "0",
  });
  return evm.finalizeTransactionSigning({
    transaction,
    rsvSignatures: [toRSV(signature as MPCSignature)],
  }) as Hex;
}

/** Broadcasts a transaction signed by signTx and returns its hash. */
export async function broadcastTx(signed: Hex): Promise<Hex> {
  const { hash } = await evm.broadcastTx(signed);
  return hash as Hex;
}

/** Signs an EVM transaction through the agent contract and MPC, then broadcasts it. */
export async function signAndSend(agent: AgentCaller, request: Parameters<typeof signTx>[1]): Promise<Hex> {
  return broadcastTx(await signTx(agent, request));
}
