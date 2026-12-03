import { getAddress, type Address } from "viem";

import data from "../generated/deployment.json";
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

/** Written by `npm run sync` from deployments/robinhood-testnet.json. */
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

export const explorerTx = (hash: string) => `https://explorer.testnet.chain.robinhood.com/tx/${hash}`;
export const explorerAddress = (address: string) => `https://explorer.testnet.chain.robinhood.com/address/${address}`;
export const nearTx = (hash: string) => `https://testnet.nearblocks.io/txns/${hash}`;
export const nearAccount = (id: string) => `https://testnet.nearblocks.io/address/${id}`;
