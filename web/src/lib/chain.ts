import { createPublicClient, defineChain, http } from "viem";
import { createConfig } from "wagmi";
import { injected } from "wagmi/connectors";
import { robinhoodTestnet } from "@veilstop/shared";

import { deployment } from "./deployment.ts";

// NEXT_PUBLIC_ROBINHOOD_RPC_URL points the page at a local fork for tests. Wallets always get
// the public RPC when they add the chain.
const rpcUrl = process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL || robinhoodTestnet.rpcUrls.default.http[0];

export const chain = defineChain({
  ...robinhoodTestnet,
  contracts: { multicall3: { address: deployment.multicall3 } },
});

export const publicClient = createPublicClient({
  chain,
  transport: http(rpcUrl, { batch: true, timeout: 15_000 }),
  batch: { multicall: { wait: 16 } },
});

export const wagmiConfig = createConfig({
  chains: [chain],
  connectors: [injected()],
  transports: { [chain.id]: http(rpcUrl, { batch: true }) },
  ssr: false,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
