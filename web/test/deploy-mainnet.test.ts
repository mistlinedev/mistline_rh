import { test } from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error plain JS deploy script
import { assertMainnetBuild, MAINNET_CHAIN_ID, MAINNET_PROJECT } from "../scripts/deploy-mainnet.mjs";
// @ts-expect-error plain JS deploy script
import { TESTNET_CHAIN_ID, TESTNET_PROJECT } from "../scripts/deploy-testnet.mjs";

// Audit F10-08: the main domain takes only a mainnet build, so a tree left synced to testnet cannot
// replace the mainnet site.
test("the main site takes only a mainnet build", () => {
  assert.equal(MAINNET_CHAIN_ID, 4663);
  assert.doesNotThrow(() => assertMainnetBuild({ chainId: MAINNET_CHAIN_ID }));
  assert.throws(() => assertMainnetBuild({ chainId: TESTNET_CHAIN_ID }), /refusing/);
  assert.throws(() => assertMainnetBuild({}), /refusing/);
  assert.throws(() => assertMainnetBuild(undefined), /refusing/);
});

test("the main and testnet sites deploy to different projects", () => {
  assert.equal(MAINNET_PROJECT, "mistline");
  assert.notEqual(MAINNET_PROJECT, TESTNET_PROJECT);
});

test("npm run deploy goes through the mainnet guard", async () => {
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.deploy, "node scripts/deploy-mainnet.mjs");
});
