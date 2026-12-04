import { test } from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error plain JS deploy script
import { assertTestnetBuild, TESTNET_CHAIN_ID, TESTNET_PROJECT, TESTNET_SITE_URL } from "../scripts/deploy-testnet.mjs";

test("the testnet site takes only a testnet build", () => {
  assert.doesNotThrow(() => assertTestnetBuild({ chainId: TESTNET_CHAIN_ID }));
  assert.throws(() => assertTestnetBuild({ chainId: 4663 }), /refusing/);
  assert.throws(() => assertTestnetBuild({}), /refusing/);
  assert.throws(() => assertTestnetBuild(undefined), /refusing/);
});

test("the testnet site has its own project and URL, apart from the main domain", () => {
  assert.notEqual(TESTNET_PROJECT, "mistline");
  assert.equal(new URL(TESTNET_SITE_URL).hostname, "testnet.mistline.tech");
});
