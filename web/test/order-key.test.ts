// F-10: the order public key is pinned at sync time and a different live answer refuses to seal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { checkedOrderKey, checkedOrderKeyVersion, ORDER_KEY_MISMATCH } from "../src/lib/order-key.ts";

const PINNED = "0x9baa5dd1a8f181c652127061b19bdb321fa1176478d19be324e8429dd54d536b";
const OTHER = "0x" + "11".repeat(32);

test("a live key equal to the pinned key is used, in any hex case", () => {
  assert.equal(checkedOrderKey(PINNED, PINNED), PINNED);
  assert.equal(checkedOrderKey(PINNED.toUpperCase().replace("0X", "0x"), PINNED), PINNED);
});

test("a live key that differs from the pinned key, or no live key, refuses to seal", () => {
  assert.throws(() => checkedOrderKey(OTHER, PINNED), { message: ORDER_KEY_MISMATCH });
  assert.throws(() => checkedOrderKey(null, PINNED), { message: ORDER_KEY_MISMATCH });
  assert.match(ORDER_KEY_MISMATCH, /not sealed/);
  assert.doesNotMatch(ORDER_KEY_MISMATCH, /[;\u2014]/, "UI copy has no semicolon or em dash");
});

test("without a pinned key the live answer is used as before", () => {
  assert.equal(checkedOrderKey(OTHER, undefined), OTHER);
  assert.equal(checkedOrderKey(null, undefined), null);
  assert.equal(checkedOrderKey(OTHER, ""), OTHER);
});

test("the generated deployment pins the same key as the deployment file", () => {
  const generated = JSON.parse(readFileSync(new URL("../src/generated/deployment.json", import.meta.url), "utf8"));
  // The generated data follows the deployment it was synced from (mainnet since launch, testnet for deploy:testnet).
  const file = generated.chainId === 4663 ? "robinhood-mainnet.json" : "robinhood-testnet.json";
  const source = JSON.parse(readFileSync(new URL(`../../deployments/${file}`, import.meta.url), "utf8"));
  assert.match(generated.tee.orderPublicKey, /^0x[0-9a-f]{64}$/);
  assert.equal(generated.tee.orderPublicKey, source.agentTee.orderPublicKey.toLowerCase());
});

test("audit F-08: the live order key version must match the pinned one", () => {
  assert.equal(checkedOrderKeyVersion(1, 1), 1);
  assert.equal(checkedOrderKeyVersion(2, undefined), 2);
  // A rotation after the site was built: nothing is sealed until the site is synced again.
  assert.throws(() => checkedOrderKeyVersion(2, 1), { message: ORDER_KEY_MISMATCH });
  for (const bad of [0, 1.5, "1", null]) assert.throws(() => checkedOrderKeyVersion(bad, undefined), { message: ORDER_KEY_MISMATCH });
});
