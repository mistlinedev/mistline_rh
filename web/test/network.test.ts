import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { robinhoodMainnet, robinhoodTestnet } from "@veilstop/shared";

import { MAINNET_CHAIN_ID, networkInfo } from "../src/lib/network.ts";
import { active as mainnetActive } from "../src/lib/active-chain/mainnet.ts";
import { active as testnetActive } from "../src/lib/active-chain/testnet.ts";
// @ts-expect-error plain JS build script
import { checkNetworkCopy, findTestnetCopy } from "../scripts/network-copy-check.mjs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const HASH = "0x" + "ab".repeat(32);
const ADDR = "0x322F0929c4625eD5bAd873c95208D54E1c003b2d";

test("M7-04: chain 4663 links the mainnet explorer and never says testnet", () => {
  assert.equal(mainnetActive.chain.id, MAINNET_CHAIN_ID);
  const n = networkInfo(mainnetActive, "mainnet");
  assert.equal(n.mainnet, true);
  assert.equal(n.chainName, "Robinhood Chain");
  assert.equal(n.nearName, "NEAR");
  assert.equal(n.networkWord, "mainnet");
  assert.equal(n.testWord, "");
  assert.equal(n.testFunds, undefined);
  assert.equal(n.explorerUrl, robinhoodMainnet.blockExplorers.default.url);
  assert.equal(n.explorerTx(HASH), `${robinhoodMainnet.blockExplorers.default.url}/tx/${HASH}`);
  assert.equal(n.explorerAddress(ADDR), `${robinhoodMainnet.blockExplorers.default.url}/address/${ADDR}`);
  assert.doesNotMatch(JSON.stringify({ ...n, tx: n.explorerTx(HASH), address: n.explorerAddress(ADDR) }), /testnet|faucet/i);
});

test("chain 46630 keeps the testnet explorer, names and faucet", () => {
  assert.equal(testnetActive.chain.id, 46630);
  const n = networkInfo(testnetActive, "testnet");
  assert.equal(n.mainnet, false);
  assert.equal(n.chainName, "Robinhood Chain testnet");
  assert.equal(n.nearName, "NEAR testnet");
  assert.equal(n.networkWord, "testnet");
  assert.equal(n.testWord, "test ");
  assert.equal(n.explorerTx(HASH), `https://explorer.testnet.chain.robinhood.com/tx/${HASH}`);
  assert.equal(n.explorerAddress(ADDR), `https://explorer.testnet.chain.robinhood.com/address/${ADDR}`);
  assert.equal(n.testFunds?.url, "https://faucet.testnet.chain.robinhood.com");
});

test("the helper follows the injected chain id, not a fixed network", () => {
  // A faucet passed with a mainnet chain is dropped, and a trailing slash on the explorer is trimmed.
  const odd = networkInfo({ chain: { ...robinhoodMainnet, blockExplorers: { default: { name: "x", url: "https://x.example/" } } }, testFunds: testnetActive.testFunds }, "mainnet");
  assert.equal(odd.testFunds, undefined);
  assert.equal(odd.explorerTx("0x1"), "https://x.example/tx/0x1");
  assert.equal(networkInfo({ chain: robinhoodTestnet }, "mainnet").nearName, "NEAR");
  assert.equal(networkInfo({ chain: { ...robinhoodTestnet, id: 4663, testnet: true } }, "testnet").mainnet, false);
  assert.throws(() => networkInfo({ chain: { ...robinhoodMainnet, blockExplorers: undefined } }, "mainnet"), /no block explorer/);
});

test("M7-04 regression: no user-facing source hardcodes the testnet explorer, faucet or testnet chain name", () => {
  const deployment = read("../src/lib/deployment.ts");
  assert.doesNotMatch(deployment, /explorer\.testnet/);
  assert.match(deployment, /export const explorerTx = network\.explorerTx/);
  assert.match(deployment, /export const explorerAddress = network\.explorerAddress/);
  const chain = read("../src/lib/chain.ts");
  assert.doesNotMatch(chain, /robinhoodTestnet/);
  const sources = [
    "../src/components/order-app.tsx",
    "../src/components/verify-view.tsx",
    "../src/components/live-status.tsx",
    "../src/components/chrome.tsx",
    "../src/components/rail.tsx",
    "../src/components/landing/parts.tsx",
    "../src/app/layout.tsx",
    "../src/app/page.tsx",
    "../src/app/docs/page.tsx",
  ];
  for (const path of sources) {
    const text = read(path);
    assert.doesNotMatch(text, /Robinhood Chain testnet/i, `${path} names the testnet chain`);
    assert.doesNotMatch(text, /explorer\.testnet|faucet\.testnet/, `${path} links a testnet URL`);
  }
  // Client components ship every branch in the bundle, so the faucet words come from the testnet module only.
  for (const path of sources.filter((p) => read(p).includes('"use client"'))) {
    assert.doesNotMatch(read(path), /faucet/i, `${path} carries faucet copy`);
  }
  assert.match(read("../src/components/verify-view.tsx"), /read live from \{network\.nearName\} and \{network\.chainName\}/);
});

test("next.config.ts picks the chain module from the synced deployment", () => {
  const config = read("../next.config.ts");
  assert.match(config, /synced\.chainId === 4663 \? "\.\/src\/lib\/active-chain\/mainnet\.ts" : "\.\/src\/lib\/active-chain\/testnet\.ts"/);
  assert.match(config, /"@veilstop\/active-chain": activeChain/);
});

function outDir(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "network-copy-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

test("the network copy check fails a mainnet build that still says testnet", () => {
  const dir = outDir({
    "index.html": "<p>Live on Robinhood Chain Testnet</p>",
    "_next/static/chunks/a.js": 'href:"https://explorer.testnet.chain.robinhood.com/tx/"',
    "app/index.txt": "Get some from the Faucet first.",
    // Only the shared chain object is cut, and only from scripts.
    "verify/index.html": 'url:"https://explorer.testnet.chain.robinhood.com" {id:46630,name:"Robinhood Chain Testnet",testnet:!0}',
    "og.png": "faucet",
  });
  try {
    const r = checkNetworkCopy({ chainId: 4663, outDir: dir });
    assert.equal(r.skipped, false);
    assert.equal(r.hits.length, 5);
    assert.ok(r.hits.some((h: string) => h.startsWith("verify/index.html: [testnet explorer]")));
    assert.ok(r.hits.some((h: string) => h.startsWith("index.html: [Robinhood Chain testnet]")));
    assert.ok(r.hits.some((h: string) => h.startsWith("_next/static/chunks/a.js: [testnet explorer]")));
    assert.ok(r.hits.some((h: string) => h.startsWith("app/index.txt: [faucet]")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the network copy check passes a clean mainnet build and skips testnet", () => {
  // The shared module's unused testnet chain object, as the bundler leaves it in a mainnet chunk.
  const deadChain =
    '(0,u.f)({id:46630,name:"Robinhood Chain Testnet",nativeCurrency:{name:"Ether",symbol:"ETH",decimals:18},rpcUrls:{default:{http:["https://rpc.testnet.chain.robinhood.com"]}},blockExplorers:{default:{name:"Blockscout",url:"https://explorer.testnet.chain.robinhood.com"}},testnet:!0});';
  const dir = outDir({
    "index.html": "<p>Live on Robinhood Chain</p>",
    "_next/static/chunks/chains.js": deadChain,
    "_next/static/chunks/a.js": 'href:"https://robinhoodchain.blockscout.com/tx/" nearName:"NEAR testnet" "On testnet only"',
  });
  try {
    assert.deepEqual(checkNetworkCopy({ chainId: 4663, outDir: dir }), { skipped: false, hits: [] });
    assert.deepEqual(findTestnetCopy(dir), []);
    const testnet = outDir({ "index.html": "Robinhood Chain testnet faucet" });
    try {
      assert.deepEqual(checkNetworkCopy({ chainId: 46630, outDir: testnet }), { skipped: true, hits: [] });
    } finally {
      rmSync(testnet, { recursive: true, force: true });
    }
    assert.throws(() => checkNetworkCopy({ chainId: 4663, outDir: join(dir, "missing") }), /no build output/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm run build runs the network copy check after next build", () => {
  const pkg = JSON.parse(read("../package.json"));
  const steps = String(pkg.scripts.build).split("&&").map((s: string) => s.trim());
  assert.ok(steps.indexOf("node scripts/network-copy-check.mjs") > steps.indexOf("next build"));
});
