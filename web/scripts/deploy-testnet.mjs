// Deploys the testnet build to its own Pages project, served at testnet.mistline.tech, so the main
// domain can carry the mainnet build. Refuses any build whose synced deployment is not Robinhood
// Chain testnet, then runs the same gates as `npm run deploy` (build, leak check, upload check).
//
//   npm run deploy:testnet
//
// The project needs the same Pages secrets as the main one (SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_EDGE_TOKEN, EDGE_HMAC_KEY, NEAR_AI_API_KEY), plus SITE_HOSTS=testnet.mistline.tech once
// the custom domain answers.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TESTNET_CHAIN_ID = 46630;
export const TESTNET_PROJECT = "mistline-testnet";
export const TESTNET_SITE_URL = "https://testnet.mistline.tech";

export function assertTestnetBuild(deployment) {
  if (deployment?.chainId !== TESTNET_CHAIN_ID) {
    throw new Error(`refusing: the synced deployment is chain ${deployment?.chainId}, the testnet site takes only ${TESTNET_CHAIN_ID}`);
  }
}

function main() {
  assertTestnetBuild(JSON.parse(readFileSync(new URL("../src/generated/deployment.json", import.meta.url), "utf8")));
  const env = { ...process.env, NEXT_PUBLIC_SITE_URL: TESTNET_SITE_URL };
  const run = (cmd) => execSync(cmd, { stdio: "inherit", env });
  run("npm run build");
  run("node scripts/leak-check.mjs");
  run("node scripts/check-upload-ready.mjs");
  run(`npx wrangler pages deploy out --project-name ${TESTNET_PROJECT} --branch master --commit-dirty=true`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
