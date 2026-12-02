// Veilstop worker agent: register, load the order key, derive the Robinhood address, run the
// trigger loop and serve a status API. No order data is logged or served.
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { parseDeployment, SupabaseOrderStore, veilstopEscrowAbi, type OrderStore } from "@veilstop/shared";
import { FileOrderStore } from "@veilstop/shared/file-store";

import { config } from "./config.ts";
import { agentValidUntil, createAgent, ensureRegistered, loadOrderKey, registerOnce } from "./agent.ts";
import { withRetry } from "./retry.ts";
import { agentEvmAddress, broadcastTx, publicClient, signTx } from "./evm.ts";
import { cachedAsync, STATUS_CACHE_MS } from "./cache.ts";
import { Renewal } from "./registration.ts";
import { chainReader } from "./chain-reader.ts";
import { Executor } from "./executor.ts";
import { OrderBook } from "./orderbook.ts";
import { TriggerLoop } from "./loop.ts";
import { sessionAllows } from "./session.ts";

// Startup steps retry instead of crashing: a restart in the TEE means a new agent account.
const startedAt = new Date().toISOString();
const agent = await withRetry("Agent setup", createAgent);
console.log(`Agent ${agent.accountId()} for contract ${config.agentContractId} (${config.localMode ? "local" : "TEE"} mode)`);

await ensureRegistered(agent);
console.log("Agent registered");

const orderKey = await withRetry("Order key", () => loadOrderKey(agent));
console.log(`Order key loaded, public key ${orderKey.publicKey}, fingerprint ${orderKey.fingerprint}`);

const evmAddress = await withRetry("Robinhood address", agentEvmAddress);
console.log(`Robinhood Chain address ${evmAddress}`);

// Renews the registration at half the attestation window, with retries, and registers again when the
// agent contract no longer knows the agent.
const renewal = new Renewal({ register: () => registerOnce(agent), validUntil: () => agentValidUntil(agent) });
await renewal.start();
console.log(`Registration valid until ${renewal.status.validUntil}, next renewal at ${renewal.status.nextAttemptAt}`);

let loop: TriggerLoop | undefined;
let deploymentInfo: { escrow: string; markets: string[]; store: string } | undefined;
if (config.triggerLoop) {
  const deployment = parseDeployment(JSON.parse(readFileSync(config.deploymentFile, "utf8")));
  if (deployment.chainId !== publicClient.chain.id) throw new Error(`deployment is for chain ${deployment.chainId}`);
  if (deployment.agent !== evmAddress) throw new Error(`escrow executor ${deployment.agent} is not this agent ${evmAddress}`);
  const store: OrderStore =
    config.supabaseUrl && config.supabaseServiceRoleKey
      ? new SupabaseOrderStore({ url: config.supabaseUrl, key: config.supabaseServiceRoleKey })
      : new FileOrderStore(config.orderStoreFile);
  const storeLabel = config.supabaseUrl ? "supabase" : "local file";
  const reader = chainReader(publicClient, deployment.escrow, deployment.multicall3);
  const book = new OrderBook({ reader, store, chainId: deployment.chainId, escrow: deployment.escrow, orderKey: orderKey.keyPair.privateKey });
  const executor = new Executor({
    client: publicClient,
    from: evmAddress,
    escrow: deployment.escrow,
    sign: (tx) => signTx(agent, { from: evmAddress, ...tx }),
    broadcast: broadcastTx,
    simulationRetryMs: config.simulationRetryMs,
    // consume_signature_budget opens a window at the first signature after the last one ran out, and
    // the window lasts an hour. Two seconds more cover clock skew against NEAR block time.
    budgetResetAt: async () => {
      const b = (await agent.view({ methodName: "get_signature_budget", args: {} })) as { window_start_ms: string; used: number; max: number };
      const start = Number(b.window_start_ms);
      if (!Number.isFinite(start)) return undefined;
      return b.used < b.max ? Date.now() : start + 3_600_000 + 2_000;
    },
    onAgentInvalid: () => void renewal.renewNow(),
  });
  const usdgDecimals = await withRetry("USDG decimals", () => publicClient.readContract({ address: deployment.escrow, abi: veilstopEscrowAbi, functionName: "usdgDecimals" }));
  loop = new TriggerLoop({
    book,
    reader,
    executor,
    tokens: Object.values(deployment.markets).map((m) => m.token),
    sessionOpen: () => sessionAllows(config.sessionPolicy, new Date()),
    nowSec: async () => (await publicClient.getBlock({ blockTag: "latest" })).timestamp,
    intervalMs: config.pollMs,
    minNotional: BigInt(Math.round(config.minNotionalUsd * 10 ** Number(usdgDecimals))),
  });
  loop.start();
  deploymentInfo = { escrow: deployment.escrow, markets: Object.keys(deployment.markets), store: storeLabel };
  console.log(`Trigger loop on escrow ${deployment.escrow}, store ${storeLabel}, session policy ${config.sessionPolicy}, minimum ${config.minNotionalUsd} USD`);
}

const app = new Hono();
app.get("/health", (c) => c.json({ ok: true }));
// Built at most once per STATUS_CACHE_MS, so a request flood cannot make the agent call NEAR or the
// Robinhood RPC per request. Loop and registration numbers come from memory.
const status = cachedAsync(async () => {
  const [budget, balance] = await Promise.all([
    agent.view({ methodName: "get_signature_budget", args: {} }).catch(() => null),
    publicClient.getBalance({ address: evmAddress }).catch(() => null),
  ]);
  return {
    agentAccountId: agent.accountId(),
    agentContractId: config.agentContractId,
    mode: config.localMode ? "local" : "tee",
    chainId: publicClient.chain.id,
    evmAddress,
    evmBalanceWei: balance === null ? null : balance.toString(),
    orderPublicKey: orderKey.publicKey,
    signatureBudget: budget,
    deployment: deploymentInfo ?? null,
    sessionPolicy: config.sessionPolicy,
    triggerLoop: loop ? { ...loop.status } : null,
    registration: { ...renewal.status },
    startedAt,
    at: new Date().toISOString(),
  };
}, STATUS_CACHE_MS);
app.get("/status", async (c) => c.json(await status()));

serve({ fetch: app.fetch, port: config.port });
console.log(`Status API on http://localhost:${config.port}/status`);
