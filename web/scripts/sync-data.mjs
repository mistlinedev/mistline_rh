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
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const web = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

const d = JSON.parse(readFileSync(root("deployments/robinhood-testnet.json"), "utf8"));
const t = d.agentTee;
if (!t?.contractId || !t.measurements || !t.composeHash) throw new Error("deployment has no approved TEE agent");

const appCompose = JSON.stringify(JSON.parse(readFileSync(root("agent/app-compose.tee.json"), "utf8")));
const hash = createHash("sha256").update(appCompose).digest("hex");
if (hash !== t.composeHash) throw new Error(`app compose hashes to ${hash}, approved ${t.composeHash}`);

const NEAR_RPC_URLS = ["https://archival-rpc.testnet.fastnear.com", "https://rpc.testnet.near.org"];
const ORDER_KEY = /^0x[0-9a-f]{64}$/i;

/** get_order_public_key from every RPC that answers, as { url, key } with key a string or null. */
async function readOrderKeys(contractId) {
  const args = Buffer.from("{}").toString("base64");
  const answers = [];
  for (const url of NEAR_RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "final", account_id: contractId, method_name: "get_order_public_key", args_base64: args } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json.result?.result)) throw new Error(JSON.stringify(json.error ?? json.result?.error ?? "no result").slice(0, 200));
      answers.push({ url, key: JSON.parse(Buffer.from(json.result.result).toString("utf8")) });
    } catch (error) {
      console.warn(`get_order_public_key on ${url} failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  return answers;
}

async function pinOrderKey() {
  const pinned = t.orderPublicKey;
  if (pinned !== undefined && (typeof pinned !== "string" || !ORDER_KEY.test(pinned))) throw new Error(`agentTee.orderPublicKey ${JSON.stringify(pinned)} is not a 32 byte hex key`);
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
    network: "testnet",
    agentContractId: t.contractId,
    ownerId: t.ownerId,
    mpcContractId: "v1.signer-prod.testnet",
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
  },
};

mkdirSync(web("src/generated"), { recursive: true });
mkdirSync(web("public/data"), { recursive: true });
writeFileSync(web("src/generated/deployment.json"), `${JSON.stringify(out, null, 2)}\n`);
writeFileSync(web("public/data/app-compose.json"), appCompose);
console.log(`synced ${d.network}: escrow ${d.escrow}, agent contract ${t.contractId}, app compose ${hash.slice(0, 12)}, order key ${orderPublicKey ?? "not pinned"}`);
