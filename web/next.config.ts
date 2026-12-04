import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// The chain module follows the synced deployment, so a mainnet bundle holds only the mainnet chain,
// explorer and copy, and a testnet bundle only the testnet ones (audit M7-04).
const synced = JSON.parse(readFileSync(new URL("./src/generated/deployment.json", import.meta.url), "utf8"));
// Turbopack takes the alias relative to this folder. The build is Turbopack only: under webpack the
// tsconfig path (always the testnet module) would win, and the load guard in deployment.ts would stop
// a mainnet build (audit F10-09).
const activeChain = synced.chainId === 4663 ? "./src/lib/active-chain/mainnet.ts" : "./src/lib/active-chain/testnet.ts";

// Static export: the site is plain files on Cloudflare Pages. Every chain, NEAR and Supabase
// read happens in the browser, so there is no server to trust or to keep running.
const config: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ["@veilstop/shared"],
  turbopack: { root: fileURLToPath(new URL("..", import.meta.url)), resolveAlias: { "@veilstop/active-chain": activeChain } },
};

export default config;
