// Copies what the web app needs from the deployment file and the measured TEE app compose:
//   src/generated/deployment.json   addresses, markets and the TEE agent contract
//   public/data/app-compose.json    the exact app compose the CVM measured (compact JSON)
// Refuses to write when the app compose does not hash to the approved compose hash, so the
// verification page can never serve a file that differs from what the contract approved.
// Also pins the order public key (audit F-10): get_order_public_key is read from the agent contract
// over public NEAR RPC views (no key) and written as tee.orderPublicKey, and the app refuses to seal
// to any other key. The key is set once on the contract, so a live answer that differs from
// agentTee.orderPublicKey in the deployment file, or RPCs that disagree, stop the sync. When no RPC
// answers, the key in the deployment file is used, and without one the sync fails.
// The order key version (audit F-08) is pinned the same way as tee.orderKeyVersion. After a rotation
// the live version differs from agentTee.orderKeyVersion (1 when absent) and the sync stops until the
// operator writes the new version and key into the deployment file, so a key change is never silent.
// The CVM's public /status URL (agentTee.phala.statusUrl, written by the tee approve step) is pinned as
// tee.statusUrl with the CVM's app id. The /api/agent-status Function relays only that URL (audit
// F-05), and a URL that is not a Phala gateway URL for the agent's port stops the sync.
// The dstack-mr reproduction of the measurements (agentTee.reproduced, written in agent/ by
// `npm run measurements -- --record`) is copied as tee.reproduced for the recipe on /verify.
// The NEAR network is agentTee.network (testnet when absent, NEAR_NETWORK must agree), written as
// near.network with its MPC contract, and the web app picks its NEAR RPCs from it. DEPLOYMENT_FILE
// picks another deployment file (default deployments/robinhood-testnet.json).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { statusUrlOf } from "../src/agent-status/relay.mjs";
import { deploymentNearNetwork, NEAR_NETWORKS } from "../../packages/shared/src/near-network.ts";

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const web = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

const d = JSON.parse(readFileSync(process.env.DEPLOYMENT_FILE || root("deployments/robinhood-testnet.json"), "utf8"));
const t = d.agentTee;
const nearNet = NEAR_NETWORKS[deploymentNearNetwork(d, process.env.NEAR_NETWORK)];
if (!t?.contractId || !t.measurements || !t.composeHash) throw new Error("deployment has no approved TEE agent");

const appCompose = JSON.stringify(JSON.parse(readFileSync(root("agent/app-compose.tee.json"), "utf8")));
const hash = createHash("sha256").update(appCompose).digest("hex");
if (hash !== t.composeHash) throw new Error(`app compose hashes to ${hash}, approved ${t.composeHash}`);

// Two independent RPCs that must agree on the order key.
const NEAR_RPC_URLS = [nearNet.archivalRpcUrl, nearNet.rpcUrls[0]];
const ORDER_KEY = /^0x[0-9a-f]{64}$/i;

/** A no-argument view from every RPC that answers, as { url, key } with key the parsed answer. */
async function readOrderKeys(contractId, method = "get_order_public_key") {
  const args = Buffer.from("{}").toString("base64");
  const answers = [];
  for (const url of NEAR_RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "final", account_id: contractId, method_name: method, args_base64: args } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json.result?.result)) throw new Error(JSON.stringify(json.error ?? json.result?.error ?? "no result").slice(0, 200));
      answers.push({ url, key: JSON.parse(Buffer.from(json.result.result).toString("utf8")) });
    } catch (error) {
      console.warn(`${method} on ${url} failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  return answers;
}

async function pinOrderKey() {
  const pinned = t.orderPublicKey;
  if (pinned !== undefined && (typeof pinned !== "string" || !ORDER_KEY.test(pinned))) throw new Error(`agentTee.orderPublicKey ${JSON.stringify(pinned)} is not a 32 byte hex key`);
  // On mainnet the key users seal to must come from the reviewed deployment file, never from whatever
  // the RPCs answer at sync time (audit F11-07).
  if (nearNet.network === "mainnet" && !pinned) throw new Error("mainnet deployment file has no agentTee.orderPublicKey: read it from two RPCs, compare with /verify, pin it, then sync");
  const answers = await readOrderKeys(t.contractId);
  if (answers.length === 0) {
    if (!pinned) throw new Error("no NEAR RPC answered get_order_public_key and the deployment file has no agentTee.orderPublicKey, refusing to sync without a pinned order key");
    console.warn(`no NEAR RPC answered, keeping agentTee.orderPublicKey ${pinned} from the deployment file`);
    return pinned.toLowerCase();
  }
  const seen = new Set(answers.map((a) => (typeof a.key === "string" ? a.key.toLowerCase() : JSON.stringify(a.key))));
  if (seen.size > 1) throw new Error(`NEAR RPCs disagree on get_order_public_key: ${answers.map((a) => `${a.url} ${JSON.stringify(a.key)}`).join(", ")}`);
  const live = answers[0].key;
  if (live === null) {
    if (pinned) throw new Error(`the agent contract has no order key, but the deployment file pins ${pinned}`);
    console.warn("the agent contract has no order key yet, nothing pinned (the app reads it live)");
    return undefined;
  }
  if (typeof live !== "string" || !ORDER_KEY.test(live)) throw new Error(`get_order_public_key answered ${JSON.stringify(live)}, not a 32 byte hex key`);
  if (pinned && pinned.toLowerCase() !== live.toLowerCase()) {
    throw new Error(`the agent contract answers order key ${live}, the deployment file pins ${pinned}. The key is set once, so check the contract before changing agentTee.orderPublicKey`);
  }
  return live.toLowerCase();
}

async function pinOrderKeyVersion() {
  const pinned = t.orderKeyVersion ?? 1;
  if (!Number.isInteger(pinned) || pinned < 1) throw new Error(`agentTee.orderKeyVersion ${JSON.stringify(t.orderKeyVersion)} is not a version`);
  const answers = await readOrderKeys(t.contractId, "get_order_key_version");
  if (answers.length === 0) {
    console.warn(`no NEAR RPC answered get_order_key_version, keeping version ${pinned} from the deployment file`);
    return pinned;
  }
  const seen = new Set(answers.map((a) => JSON.stringify(a.key)));
  if (seen.size > 1) throw new Error(`NEAR RPCs disagree on get_order_key_version: ${answers.map((a) => `${a.url} ${JSON.stringify(a.key)}`).join(", ")}`);
  const live = answers[0].key;
  if (!Number.isInteger(live) || live < 1) throw new Error(`get_order_key_version answered ${JSON.stringify(live)}`);
  if (live !== pinned) {
    throw new Error(
      `the agent contract is at order key version ${live}, the deployment file pins ${pinned}. After a rotation, wait until the agent publishes the new key, then set agentTee.orderKeyVersion to ${live} and agentTee.orderPublicKey to the new get_order_public_key in the deployment file and sync again`,
    );
  }
  return live;
}

/** tee.statusUrl and tee.appId from the deployment file, or nothing when no CVM records one. */
function pinStatusUrl() {
  const p = t.phala;
  if (!p?.statusUrl) {
    console.warn("no agentTee.phala.statusUrl, the site falls back to the NEAR registry for agent liveness");
    return {};
  }
  // Without the app id the relay would accept any CVM's status URL, so a status URL needs one.
  if (typeof p.appId !== "string" || !/^[0-9a-f]{40}$/.test(p.appId)) {
    throw new Error(`agentTee.phala.statusUrl is set but agentTee.phala.appId ${JSON.stringify(p.appId)} is not a 40 hex char app id`);
  }
  const pinned = { statusUrl: p.statusUrl, appId: p.appId };
  if (statusUrlOf({ tee: pinned }) !== p.statusUrl) {
    throw new Error(`agentTee.phala.statusUrl ${JSON.stringify(p.statusUrl)} is not https://<app id ${p.appId}>-3140.dstack-<gateway>.phala.network/status`);
  }
  return pinned;
}

const status = pinStatusUrl();
const orderKeyVersion = await pinOrderKeyVersion();
const orderPublicKey = await pinOrderKey();

const out = {
  network: d.network,
  chainId: d.chainId,
  escrow: d.escrow,
  escrowBlock: d.escrowBlock,
  agent: d.agent,
  usdg: d.usdg,
  multicall3: d.multicall3,
  markets: Object.fromEntries(
    Object.entries(d.markets).map(([symbol, m]) => [symbol, { symbol, token: m.token, feed: m.feed, pool: m.pool, fee: m.fee, stockIsToken0: m.stockIsToken0 }]),
  ),
  near: {
    network: nearNet.network,
    agentContractId: t.contractId,
    ownerId: t.ownerId,
    mpcContractId: nearNet.mpcContractId,
  },
  tee: {
    platform: "Phala Cloud, Intel TDX",
    dstackVersion: t.dstackVersion,
    instanceType: t.instanceType,
    image: t.image,
    composeHash: t.composeHash,
    measurements: t.measurements,
    evmAddress: t.evmAddress,
    orderPublicKey,
    orderKeyVersion,
    ...status,
    ...(t.reproduced ? { reproduced: t.reproduced } : {}),
  },
};

mkdirSync(web("src/generated"), { recursive: true });
mkdirSync(web("public/data"), { recursive: true });
writeFileSync(web("src/generated/deployment.json"), `${JSON.stringify(out, null, 2)}\n`);
writeFileSync(web("public/data/app-compose.json"), appCompose);
console.log(`synced ${d.network}: escrow ${d.escrow}, agent contract ${t.contractId}, app compose ${hash.slice(0, 12)}, order key v${orderKeyVersion} ${orderPublicKey ?? "not pinned"}`);
