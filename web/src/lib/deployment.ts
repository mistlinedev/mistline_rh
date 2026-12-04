import { getAddress, type Address } from "viem";
import { NEAR_NETWORKS, parseNearNetwork } from "@veilstop/shared";

import { active } from "@veilstop/active-chain";

import data from "../generated/deployment.json";
import { MAINNET_CHAIN_ID, networkInfo } from "./network.ts";
import type { Reproduced } from "./reproduce.ts";

export interface WebMarket {
  symbol: string;
  token: Address;
  feed: Address;
  pool: Address;
  /** True when the Stock Token is the pool's token0, so a sell swaps zero for one. */
  stockIsToken0: boolean;
}

export interface TeeMeasurements {
  rtmrs: { mrtd: string; rtmr0: string; rtmr1: string; rtmr2: string };
  key_provider_event_digest: string;
  app_compose_hash_payload: string;
}

/** Written by `npm run sync` from the deployment file (deployments/robinhood-testnet.json by default). */
export const deployment = {
  network: data.network,
  chainId: data.chainId,
  escrow: getAddress(data.escrow),
  escrowBlock: BigInt(data.escrowBlock),
  agent: getAddress(data.agent),
  usdg: getAddress(data.usdg),
  multicall3: getAddress(data.multicall3),
  markets: Object.values(data.markets).map((m) => ({
    symbol: m.symbol,
    token: getAddress(m.token),
    feed: getAddress(m.feed),
    pool: getAddress(m.pool),
    stockIsToken0: Boolean(m.stockIsToken0),
  })) as WebMarket[],
  near: data.near,
  tee: {
    ...data.tee,
    evmAddress: getAddress(data.tee.evmAddress),
    measurements: data.tee.measurements as TeeMeasurements,
    /** get_order_public_key pinned by `npm run sync`, absent when the sync had none (audit F-10). */
    orderPublicKey: (data.tee as { orderPublicKey?: string }).orderPublicKey,
    /** get_order_key_version pinned by `npm run sync` together with the key (audit F-08). */
    orderKeyVersion: (data.tee as { orderKeyVersion?: number }).orderKeyVersion,
    /** The CVM's public /status page, pinned at sync and read through /api/agent-status (audit F-05). */
    statusUrl: (data.tee as { statusUrl?: string }).statusUrl,
    /** The dstack-mr reproduction recorded by `npm run measurements -- --record` in agent/ (MAINNET.md M2). */
    reproduced: (data.tee as { reproduced?: Reproduced }).reproduced,
  },
};

// next.config.ts picks the active chain module from the same synced file. A build whose module and
// deployment disagree on mainnet would link and label the wrong chain, so it stops here (audit M7-04).
if ((active.chain.id === MAINNET_CHAIN_ID) !== (data.chainId === MAINNET_CHAIN_ID)) {
  throw new Error(`the active chain module is chain ${active.chain.id} but the synced deployment is chain ${data.chainId}`);
}

/** The chain object of the build, with its explorer. */
export const activeChain = active.chain;
/** Network names, explorer links and testnet-only help for the synced deployment. */
export const network = networkInfo(active, data.near.network);
export const explorerTx = network.explorerTx;
export const explorerAddress = network.explorerAddress;
const nearblocks = NEAR_NETWORKS[parseNearNetwork(data.near.network)].nearblocksUrl;
export const nearTx = (hash: string) => `${nearblocks}/txns/${hash}`;
export const nearAccount = (id: string) => `${nearblocks}/address/${id}`;
