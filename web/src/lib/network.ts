// Network words and explorer links for the synced deployment (audit M7-04). Pure: the active chain
// comes in as an argument, so tests can pass either chain and the browser bundle holds only the one
// the build was made for (next.config.ts aliases @veilstop/active-chain to the matching module).

import type { Chain } from "viem";

export const MAINNET_CHAIN_ID = 4663;

/** Testnet-only help. A mainnet module leaves it out, so no faucet text reaches a mainnet bundle. */
export interface TestFunds {
  url: string;
  /** Link text for the faucet. */
  name: string;
  /** How many test Stock Tokens the faucet gives per day. */
  perDay: number;
}

/** What the per-chain module (src/lib/active-chain/*.ts) provides. */
export interface ActiveChain {
  chain: Chain;
  testFunds?: TestFunds;
}

export interface NetworkInfo {
  chainId: number;
  mainnet: boolean;
  /** "Robinhood Chain" on mainnet, "Robinhood Chain testnet" on testnet. */
  chainName: string;
  /** "NEAR" on NEAR mainnet, "NEAR testnet" on testnet. */
  nearName: string;
  /** Short word for the live network, "mainnet" or "testnet". */
  networkWord: "mainnet" | "testnet";
  /** "test " before a token name on testnet, empty on mainnet. */
  testWord: "" | "test ";
  explorerUrl: string;
  explorerTx: (hash: string) => string;
  explorerAddress: (address: string) => string;
  testFunds?: TestFunds;
}

export function networkInfo(active: ActiveChain, nearNetwork: string): NetworkInfo {
  const { chain } = active;
  const mainnet = chain.id === MAINNET_CHAIN_ID && chain.testnet !== true;
  const base = chain.blockExplorers?.default.url;
  if (!base) throw new Error(`chain ${chain.id} has no block explorer`);
  const explorerUrl = base.replace(/\/+$/, "");
  // Built from the chain's own name at run time, so a mainnet bundle never carries the testnet words.
  const chainName = mainnet ? chain.name : `${chain.name.replace(/\s+testnet$/i, "")} testnet`;
  return {
    chainId: chain.id,
    mainnet,
    chainName,
    nearName: nearNetwork === "mainnet" ? "NEAR" : `NEAR ${nearNetwork}`,
    networkWord: mainnet ? "mainnet" : "testnet",
    testWord: mainnet ? "" : "test ",
    explorerUrl,
    explorerTx: (hash) => `${explorerUrl}/tx/${hash}`,
    explorerAddress: (address) => `${explorerUrl}/address/${address}`,
    testFunds: mainnet ? undefined : active.testFunds,
  };
}
