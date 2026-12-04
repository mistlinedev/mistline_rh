// Deploys the mainnet build to the main Pages project, served at mistline.tech. Refuses any build
// whose synced deployment is not Robinhood Chain mainnet (audit F10-08: the testnet redeploy leaves
// the tree synced to testnet, and a plain deploy then put the testnet app on the main domain), then
// runs the build, the leak check and the upload check before the upload.
//
//   npm run deploy
//
// The testnet build goes to its own project with `npm run deploy:testnet`.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAINNET_CHAIN_ID = 4663;
export const MAINNET_PROJECT = "mistline";

export function assertMainnetBuild(deployment) {
  if (deployment?.chainId !== MAINNET_CHAIN_ID) {
    throw new Error(
      `refusing: the synced deployment is chain ${deployment?.chainId}, the main site takes only ${MAINNET_CHAIN_ID}. Sync the mainnet deployment first (DEPLOYMENT_FILE=../deployments/robinhood-mainnet.json npm run sync), or use npm run deploy:testnet`,
    );
  }
}

function main() {
  // Checked before the build and again after it, since the build reads the same synced file.
  const synced = () => JSON.parse(readFileSync(new URL("../src/generated/deployment.json", import.meta.url), "utf8"));
  assertMainnetBuild(synced());
  const run = (cmd) => execSync(cmd, { stdio: "inherit" });
  run("npm run build");
  assertMainnetBuild(synced());
  run("node scripts/leak-check.mjs");
  run("node scripts/check-upload-ready.mjs");
  run(`npx wrangler pages deploy out --project-name ${MAINNET_PROJECT} --branch master --commit-dirty=true`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
