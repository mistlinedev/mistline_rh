import { getAddress, type Address } from "viem";

import data from "../generated/deployment.json";

export interface WebMarket {
  symbol: string;
  token: Address;
  feed: Address;
  pool: Address;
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
  })) as WebMarket[],
  near: data.near,
  tee: {
    ...data.tee,
    evmAddress: getAddress(data.tee.evmAddress),
    measurements: data.tee.measurements as TeeMeasurements,
    /** get_order_public_key pinned by `npm run sync`, absent when the sync had none (audit F-10). */
    orderPublicKey: (data.tee as { orderPublicKey?: string }).orderPublicKey,
  },
};

export const explorerTx = (hash: string) => `https://explorer.testnet.chain.robinhood.com/tx/${hash}`;
export const explorerAddress = (address: string) => `https://explorer.testnet.chain.robinhood.com/address/${address}`;
export const nearTx = (hash: string) => `https://testnet.nearblocks.io/txns/${hash}`;
export const nearAccount = (id: string) => `https://testnet.nearblocks.io/address/${id}`;
