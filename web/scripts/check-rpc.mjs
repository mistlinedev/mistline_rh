// Runs before next build (npm prebuild). Loads the same .env files Next loads for a production build,
// reads the deployment's chain id and refuses the build when the RPC settings are unsafe for it
// (rules in rpc-guard.mjs). It prints hosts only, never a full provider URL.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";

import { checkRpc } from "./rpc-guard.mjs";

const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
nextEnv.loadEnvConfig(webDir, false, { info: () => {}, error: (...a) => console.error(...a) });

const deployment = JSON.parse(readFileSync(join(webDir, "src", "generated", "deployment.json"), "utf8"));
const { problems, notes } = await checkRpc({
  chainId: deployment.chainId,
  provider: process.env.NEXT_PUBLIC_RPC_PROVIDER_URL,
  fork: process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL,
});

for (const n of notes) console.log(`rpc check: ${n}`);
if (problems.length) {
  console.error(`rpc check: build refused for chain ${deployment.chainId}`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`rpc check: chain ${deployment.chainId} ok`);
