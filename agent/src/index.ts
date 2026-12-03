// Veilstop worker agent: register, load the order key, derive the Robinhood address, run the
// trigger loop and serve a status API. No order data is logged or served.
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { parseDeployment, SupabaseOrderStore, veilstopEscrowAbi, type OrderStore } from "@veilstop/shared";
import { FileOrderStore } from "@veilstop/shared/file-store";

import { config } from "./config.ts";
import { agentValidUntil, createAgent, createFunding, deleteAgentAccount, ensureRegistered, loadOrderKey, mpcCkdKeySources, OrderKeyRing, orderKeyVersion, registerOnce, unregisterAgent } from "./agent.ts";
import { checkMpcCkdKey, MpcKeyPinError, resolvePinnedMpcCkdKey } from "./mpc-key.ts";
import { withRetry } from "./retry.ts";
import { agentEvmAddress, broadcastTx, publicClient, signTx } from "./evm.ts";
import { cachedAsync, STATUS_CACHE_MS } from "./cache.ts";
import { Renewal } from "./registration.ts";
import { chainReader } from "./chain-reader.ts";
import { Executor } from "./executor.ts";
import { OrderBook } from "./orderbook.ts";
import { TriggerLoop } from "./loop.ts";
import { sessionAllows } from "./session.ts";
import { sweep, withDeadline } from "./sweep.ts";

// Startup steps retry instead of crashing: a restart in the TEE means a new agent account.
const startedAt = new Date().toISOString();

// The MPC CKD domain key is pinned in the measured compose. Checked first, before any account is
// funded: a missing pin, or an RPC that answers another key, parks the agent for good. An RPC outage
// only retries, and every RPC gets 15 s per read (mpc-key.ts).
const PARK_MS = 24 * 3_600_000;
/**
 * A pin error does not go away on a restart, so the agent logs it once and sleeps instead of exiting.
 * Exiting would make the container restart and fail again in a loop. Nothing is funded yet, so a
 * stop signal only exits.
 */
async function park(error: MpcKeyPinError): Promise<never> {
  console.error(`${error.message}. The agent stays parked until the compose pins the right key and the CVM is redeployed`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(0));
  for (;;) await new Promise((resolve) => setTimeout(resolve, PARK_MS));
}
const { mpcCkdKey, mpcRpcsAgreeing } = await (async () => {
  try {
    const key = resolvePinnedMpcCkdKey({ pinned: config.mpcCkdPublicKey, mpcContractId: config.mpcContractId, localMode: config.localMode });
    const agreeing = await withRetry("MPC key check", () => checkMpcCkdKey(key, mpcCkdKeySources()), { fatal: (e) => e instanceof MpcKeyPinError });
    return { mpcCkdKey: key, mpcRpcsAgreeing: agreeing };
  } catch (error) {
    if (error instanceof MpcKeyPinError) return park(error);
    throw error;
  }
})();
console.log(`MPC CKD key ${mpcCkdKey.slice(0, 24)}... pinned, ${mpcRpcsAgreeing} of ${config.nearRpcUrls.length} NEAR RPCs agree`);
const agent = await withRetry("Agent setup", createAgent);
console.log(`Agent ${agent.accountId()} for contract ${config.agentContractId} (${config.localMode ? "local" : "TEE"} mode)`);

// The sponsor keeps the agent account between a floor and a small target (funding.ts) instead of
// sending 1.5 NEAR per boot, which was lost whenever a CVM died.
const funding = createFunding(agent);
let renewal: Renewal | undefined;
let loop: TriggerLoop | undefined;
let orderKeyTimer: NodeJS.Timeout | undefined;
let bootRegister: Promise<void> | undefined;

// Clean shutdown (docker stop, a graceful CVM shutdown): stop filling, leave the agent contract and
// hand the account's NEAR back to the sponsor (sweep.ts). After a crash nothing runs here, and the
// account keeps at most the funding target. Local mode reuses its account, so it only exits. The
// handlers are installed as soon as the account exists, so a stop during boot still sweeps.
const SHUTDOWN_DEADLINE_MS = 45_000;
let shuttingDown = false;
/** Resolves once nothing can send a NEAR transaction any more: no fill, no top-up, no registration. */
async function settle(): Promise<void> {
  await Promise.all([loop?.stop(), funding.stop(), renewal?.stop(), bootRegister?.catch(() => undefined)]);
}
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  clearInterval(orderKeyTimer);
  if (!config.localMode) {
    await withDeadline(
      () => sweep({ stop: settle, unregister: () => unregisterAgent(agent), deleteAccount: () => deleteAgentAccount(agent) }),
      SHUTDOWN_DEADLINE_MS,
      { unregistered: false, deleted: false },
    );
  } else {
    await settle();
  }
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void shutdown(signal));
/** Boot stops at the next step once a shutdown started, so nothing new starts while the sweep runs. */
const bootGate = (): Promise<void> => (shuttingDown ? new Promise<never>(() => undefined) : Promise.resolve());

await ensureRegistered(agent, funding, (attempt) => {
  bootRegister = attempt;
});
await bootGate();
console.log(`Agent registered, account funded to ${funding.targetNear} NEAR, topped up below ${funding.floorNear}`);
funding.every();

// Every order key version up to the current one (audit F-08): older versions open orders sealed
// before a rotation. A rotation is picked up by the refresh below without a restart.
const orderKeys = new OrderKeyRing((v) => loadOrderKey(agent, v, mpcCkdKey), () => orderKeyVersion(agent));
await withRetry("Order key", () => orderKeys.refresh());
await bootGate();
for (const v of orderKeys.versions) console.log(`Order key v${v} loaded`);
console.log(`Order key current v${orderKeys.current?.version}, public key ${orderKeys.current?.publicKey}, fingerprint ${orderKeys.current?.fingerprint}`);
let orderKeyRefreshError: string | null = null;
orderKeyTimer = setInterval(() => {
  orderKeys
    .refresh()
    .then((added) => {
      orderKeyRefreshError = null;
      for (const v of added) console.log(`Order key v${v} loaded after a rotation, public key ${orderKeys.current?.publicKey}`);
    })
    .catch((error: unknown) => {
      orderKeyRefreshError = error instanceof Error ? error.message.slice(0, 200) : "order key refresh failed";
      console.log(`Order key refresh failed: ${orderKeyRefreshError}`);
    });
}, config.orderKeyRefreshMs).unref();

const evmAddress = await withRetry("Robinhood address", agentEvmAddress);
await bootGate();
console.log(`Robinhood Chain address ${evmAddress}`);

// Renews the registration at half the attestation window, with retries, and registers again when the
// agent contract no longer knows the agent.
const renewing = new Renewal({ register: () => registerOnce(agent, funding), validUntil: () => agentValidUntil(agent) });
renewal = renewing;
await renewing.start();
await bootGate();
console.log(`Registration valid until ${renewing.status.validUntil}, next renewal at ${renewing.status.nextAttemptAt}`);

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
  const book = new OrderBook({ reader, store, chainId: deployment.chainId, escrow: deployment.escrow, orderKey: (v) => orderKeys.privateKey(v) });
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
    onAgentInvalid: () => void renewing.renewNow(),
  });
  const usdgDecimals = await withRetry("USDG decimals", () => publicClient.readContract({ address: deployment.escrow, abi: veilstopEscrowAbi, functionName: "usdgDecimals" }));
  await bootGate();
  const trigger = new TriggerLoop({
    book,
    reader,
    executor,
    tokens: Object.values(deployment.markets).map((m) => m.token),
    sessionOpen: () => sessionAllows(config.sessionPolicy, new Date()),
    nowSec: async () => (await publicClient.getBlock({ blockTag: "latest" })).timestamp,
    intervalMs: config.pollMs,
    minNotional: BigInt(Math.round(config.minNotionalUsd * 10 ** Number(usdgDecimals))),
  });
  loop = trigger;
  trigger.start();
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
    orderPublicKey: orderKeys.current?.publicKey ?? null,
    orderKeyVersion: orderKeys.current?.version ?? null,
    orderKeyVersions: orderKeys.versions,
    orderKeyRefreshError,
    signatureBudget: budget,
    deployment: deploymentInfo ?? null,
    sessionPolicy: config.sessionPolicy,
    triggerLoop: loop ? { ...loop.status } : null,
    registration: { ...renewing.status },
    funding: { ...funding.status },
    startedAt,
    at: new Date().toISOString(),
  };
}, STATUS_CACHE_MS);
app.get("/status", async (c) => c.json(await status()));

serve({ fetch: app.fetch, port: config.port });
console.log(`Status API on http://localhost:${config.port}/status`);
