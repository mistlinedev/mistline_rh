import { defineChain, type Address } from "viem";

/** Robinhood Chain testnet. Not bundled in viem, so it is defined here. */
export const robinhoodTestnet = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://explorer.testnet.chain.robinhood.com" } },
  testnet: true,
});

/** Robinhood Chain mainnet. Read only in Veilstop until mainnet is approved. */
export const robinhoodMainnet = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
});

/** Canonical mainnet addresses, verified on chain on 2026-11-24. */
export const mainnetAddresses = {
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  uniswapV3Factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA",
  markets: {
    TSLA: {
      token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
      feed: "0x4A1166a659A55625345e9515b32adECea5547C38",
      pool: "0xf4ACdAEEB7022862A763C9B1B885e11191c889E3",
    },
  },
} as const satisfies {
  usdg: Address;
  uniswapV3Factory: Address;
  markets: Record<string, { token: Address; feed: Address; pool: Address }>;
};
