import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { MAINNET_CHAIN_ID, networkLine } from "../src/lib/legal.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the network line never calls mainnet tokens test tokens, nor testnet tokens real", () => {
  assert.match(networkLine(MAINNET_CHAIN_ID), /mainnet/);
  assert.doesNotMatch(networkLine(MAINNET_CHAIN_ID), /test tokens|testnet/);
  assert.match(networkLine(46630), /testnet/);
  assert.match(networkLine(46630), /no value/);
});

test("Terms and Privacy are in the footer and the sitemap", () => {
  const chrome = read("../src/components/chrome.tsx");
  const sitemap = read("../src/app/sitemap.ts");
  for (const path of ["/terms/", "/privacy/"]) {
    assert.ok(chrome.includes(`href: "${path}"`), `footer links ${path}`);
    assert.ok(sitemap.includes(`"${path}"`), `sitemap lists ${path}`);
  }
});

test("the order box asks for the Terms under a new storage key, so an old tick does not count", () => {
  const app = read("../src/components/order-app.tsx");
  assert.ok(app.includes('href="/terms/"'));
  assert.ok(app.includes('"veilstop:disclaimer:v2"'));
  assert.ok(!app.includes('"veilstop:disclaimer:v1"'));
});

test("the legal pages state the contract facts they rely on", () => {
  const terms = read("../src/app/terms/page.tsx");
  const escrow = read("../../contracts/src/VeilstopEscrow.sol");
  // Pausing and disabling stop fills too, and never cancels.
  assert.match(terms, /stops new orders and fills/);
  assert.match(escrow, /Stops order creation and execution\. Cancels keep working\./);
  assert.match(escrow, /function cancelOrder\(uint256 orderId\) external nonReentrant \{/);
  // The slippage limit is hidden in the commitment, not a createOrder argument.
  const privacy = read("../src/app/privacy/page.tsx");
  assert.match(privacy, /hides your trigger and your slippage limit/);
  assert.match(escrow, /function createOrder\(address token, uint256 amount, bytes32 commitment, uint64 expiry\)/);
});
