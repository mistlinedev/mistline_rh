import { createPublicClient, defineChain, fallback, http, type Chain, type Transport } from "viem";
import { createConfig } from "wagmi";
import { injected } from "wagmi/connectors";
import { robinhoodMainnet, robinhoodTestnet } from "@veilstop/shared";

import { deployment } from "./deployment.ts";
import { pageRpcUrls } from "./rpc.ts";

const base: Chain = deployment.chainId === robinhoodMainnet.id ? robinhoodMainnet : robinhoodTestnet;

// Page reads go to the provider RPC first and fall back to the public one (rpc.ts). The chain object
// below keeps only the public RPC, which is what a wallet gets when it adds the chain.
export const readRpcUrls = pageRpcUrls({
  fork: process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL,
  provider: process.env.NEXT_PUBLIC_RPC_PROVIDER_URL,
  publicUrl: base.rpcUrls.default.http[0],
});

function readTransport(options: { batch: true; timeout?: number }): Transport {
  if (readRpcUrls.length === 1) return http(readRpcUrls[0], options);
  return fallback(
    readRpcUrls.map((url) => http(url, options)),
    { retryCount: 1 },
  );
}

export const chain = defineChain({
  ...base,
  contracts: { multicall3: { address: deployment.multicall3 } },
});

export const publicClient = createPublicClient({
  chain,
  transport: readTransport({ batch: true, timeout: 15_000 }),
  batch: { multicall: { wait: 16 } },
});

export const wagmiConfig = createConfig({
  chains: [chain],
  connectors: [injected()],
  transports: { [chain.id]: readTransport({ batch: true }) },
  ssr: false,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
