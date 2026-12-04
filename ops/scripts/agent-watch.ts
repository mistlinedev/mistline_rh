// Agent watch: one pass per call, run every 5 minutes by a systemd timer on the VPS during the public
// testnet. Reads get_agents from the NEAR agent contract (a public view call, no key) and, when
// STATUS_URL is set, the agent's public /status page, and sends a Telegram message only when something
// changed (see src/agent-watch.ts). Depends only on Node, so the VPS needs no build and no npm install.
//   node --experimental-strip-types --no-warnings scripts/agent-watch.ts          one pass
//   ... scripts/agent-watch.ts --dry      decide and print, sends nothing and keeps the state
// Env: AGENT_CONTRACT_ID (default from DEPLOYMENT_FILE agentTee.contractId), DEPLOYMENT_FILE,
// WATCH_STATE_FILE (default ~/.local/state/mistline-agent-watch.json), TELEGRAM_BOT_TOKEN,
// TELEGRAM_CHAT_ID, STATUS_URL (optional, the CVM's /status), STALE_TICK_SECONDS (default 180),
// HISTORY_LOADING_MINUTES (default 10), NEAR_RPC_URL (optional, tried first before the public RPCs of
// the deployment's NEAR network, agentTee.network, testnet when absent; NEAR_NETWORK must agree).
// M3 checks (src/watch-checks.ts): ROBINHOOD_RPC_URL (default the public RPC of the deployment's
// chain), AGENT_EVM_ADDRESS (default the deployment's agent) with AGENT_MIN_ETH (default 0.001),
// SPONSOR_ACCOUNT_ID (the check is off when unset) with SPONSOR_MIN_NEAR (default 3), and every
// market's feed from the deployment file with FEED_STALE_MINUTES (default 420, set "420,AAPL=600"
// on the VPS for AAPL's longer gaps) counted in FEED_HOURS (regular, the default, or extended).
// Throws at start when markets or an agent address need a Robinhood Chain RPC and none resolves.
// The token is read from the environment and never printed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { deploymentNearNetwork, NEAR_NETWORKS, nearRpcNetworkCheck } from "../src/near-network.ts";
import { decide, historyLoadingMs, isValidEntry, parseLiveStatus, parseState, staleTickMs, type AgentEntry, type LiveCheck, type LiveStatus } from "../src/agent-watch.ts";
import {
  chainRpcUrl,
  decideChecks,
  decodeLatestRound,
  DEFAULT_AGENT_MIN_ETH,
  DEFAULT_SPONSOR_MIN_NEAR,
  formatUnits,
  parseFeedLimits,
  parseMarketHours,
  parseUnits,
  type ChecksConfig,
  type FeedReading,
} from "../src/watch-checks.ts";

const STATUS_TIMEOUT_MS = 10_000;
const dry = process.argv.includes("--dry");

interface DeploymentFile {
  chainId?: number;
  agent?: string;
  agentTee?: { contractId?: string; network?: string };
  markets?: Record<string, { symbol?: string; feed?: string }>;
}

const deploymentPath = process.env.DEPLOYMENT_FILE ?? new URL("../../deployments/robinhood-testnet.json", import.meta.url).pathname;
function loadDeployment(): DeploymentFile | undefined {
  try {
    return JSON.parse(readFileSync(deploymentPath, "utf8")) as DeploymentFile;
  } catch {
    return undefined;
  }
}
const deployment = loadDeployment();
const nearNet = NEAR_NETWORKS[deploymentNearNetwork(deployment, process.env.NEAR_NETWORK)];
// NEAR_RPC_URL is dropped when it serves the other network: an implicit account such as the sponsor
// can exist on both, and its balance there would silence the low balance alert (audit F11-08).
const envRpc = process.env.NEAR_RPC_URL;
const envRpcWrong = envRpc ? (await nearRpcNetworkCheck([envRpc], nearNet.network)).wrong : [];
if (envRpcWrong.length > 0) console.error(`ignoring NEAR_RPC_URL, ${envRpcWrong[0]}`);
// The order the watch always used: archival, FastNEAR, then near.org.
const NEAR_RPC_URLS = [envRpcWrong.length > 0 ? undefined : envRpc, nearNet.archivalRpcUrl, ...nearNet.rpcUrls.filter((u) => u !== nearNet.archivalRpcUrl).reverse()].filter((u): u is string => !!u);

function contractId(): string {
  if (process.env.AGENT_CONTRACT_ID) return process.env.AGENT_CONTRACT_ID;
  const id = deployment?.agentTee?.contractId;
  if (typeof id !== "string") throw new Error(`no agentTee.contractId in ${deploymentPath}`);
  return id;
}

/** One NEAR view query on the first RPC that answers, undefined when none does. */
async function nearQuery(params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  for (const url of NEAR_RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { finality: "final", ...params } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: Record<string, unknown> };
      if (json.result && !("error" in json.result)) return json.result;
    } catch {
      // Next RPC.
    }
  }
  return undefined;
}

/** Available NEAR of an account in yocto: the balance less what its storage locks (1e19 yocto a byte). */
async function nearAvailable(account: string): Promise<bigint | undefined> {
  const r = await nearQuery({ request_type: "view_account", account_id: account });
  if (typeof r?.amount !== "string" || typeof r.storage_usage !== "number") return undefined;
  const amount = BigInt(r.amount);
  const locked = BigInt(r.storage_usage) * 10n ** 19n;
  return amount > locked ? amount - locked : 0n;
}

/** One Robinhood Chain JSON-RPC call, undefined on any failure. */
async function chainCall(url: string, method: string, params: unknown[]): Promise<string | undefined> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { result?: unknown };
    return typeof json.result === "string" ? json.result : undefined;
  } catch {
    return undefined;
  }
}

async function getAgents(account: string): Promise<AgentEntry[] | undefined> {
  const args = Buffer.from("{}").toString("base64");
  for (const url of NEAR_RPC_URLS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "call_function", finality: "final", account_id: account, method_name: "get_agents", args_base64: args } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: { result?: number[] }; error?: unknown };
      if (!json.result?.result) continue;
      const agents = JSON.parse(Buffer.from(json.result.result).toString("utf8"));
      if (Array.isArray(agents)) return agents as AgentEntry[];
    } catch {
      // Next RPC.
    }
  }
  return undefined;
}

/** STATUS_URL as given, with /status added when only the host is set. */
function statusUrl(): string | undefined {
  const raw = process.env.STATUS_URL?.trim();
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/status";
  return url.toString();
}

/** One short fetch of the agent's /status, undefined on any failure. */
async function getStatus(url: string): Promise<LiveStatus | undefined> {
  try {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    return parseLiveStatus(await res.json());
  } catch {
    return undefined;
  }
}

async function send(text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) {
    console.log(JSON.stringify({ warn: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing, message not sent" }));
    return false;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Testnet and mainnet watches share one chat, so every message names its network.
    body: JSON.stringify({ chat_id: chat, text: text.replaceAll("Mistline watch:", `Mistline watch (${nearNet === NEAR_NETWORKS.mainnet ? "mainnet" : "testnet"}):`), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  });
  return res.ok;
}

const stateFile = process.env.WATCH_STATE_FILE ?? join(homedir(), ".local/state/mistline-agent-watch.json");
let saved: string | undefined;
try {
  saved = readFileSync(stateFile, "utf8");
} catch {
  saved = undefined;
}
const prev = parseState(saved);
const account = contractId();
const liveUrl = statusUrl();
const staleMs = staleTickMs(process.env.STALE_TICK_SECONDS);
const loadingMs = historyLoadingMs(process.env.HISTORY_LOADING_MINUTES);

// M3 checks. Config errors throw here, before anything is read or sent.
const agentAddress = process.env.AGENT_EVM_ADDRESS?.trim() || deployment?.agent;
const sponsorAccount = process.env.SPONSOR_ACCOUNT_ID?.trim();
const markets = Object.entries(deployment?.markets ?? {}).flatMap(([key, m]) => (typeof m.feed === "string" ? [{ symbol: m.symbol ?? key, feed: m.feed }] : []));
const rpcUrl = chainRpcUrl(process.env.ROBINHOOD_RPC_URL, deployment?.chainId, markets.length, agentAddress);
const checksConfig: ChecksConfig = {
  agentEth: rpcUrl && agentAddress ? { address: agentAddress, minWei: parseUnits(process.env.AGENT_MIN_ETH || DEFAULT_AGENT_MIN_ETH, 18, "AGENT_MIN_ETH") } : undefined,
  sponsor: sponsorAccount ? { account: sponsorAccount, minYocto: parseUnits(process.env.SPONSOR_MIN_NEAR || DEFAULT_SPONSOR_MIN_NEAR, 24, "SPONSOR_MIN_NEAR") } : undefined,
  feedLimitMs: parseFeedLimits(process.env.FEED_STALE_MINUTES),
  marketHours: parseMarketHours(process.env.FEED_HOURS),
};

async function agentEth(): Promise<bigint | undefined> {
  if (!checksConfig.agentEth || !rpcUrl) return undefined;
  const hex = await chainCall(rpcUrl, "eth_getBalance", [checksConfig.agentEth.address, "latest"]);
  return hex && /^0x[0-9a-fA-F]+$/.test(hex) ? BigInt(hex) : undefined;
}

async function feedReadings(): Promise<FeedReading[]> {
  if (!rpcUrl) return [];
  // latestRoundData(), one call per market in sequence, few markets.
  const out: FeedReading[] = [];
  for (const m of markets) {
    const hex = await chainCall(rpcUrl, "eth_call", [{ to: m.feed, data: "0xfeaf968c" }, "latest"]);
    out.push({ symbol: m.symbol, updatedAtSec: hex ? decodeLatestRound(hex)?.updatedAtSec : undefined });
  }
  return out;
}

const [agents, liveStatus, agentEthWei, sponsorYocto, feeds] = await Promise.all([
  getAgents(account),
  liveUrl ? getStatus(liveUrl) : Promise.resolve(undefined),
  agentEth(),
  sponsorAccount ? nearAvailable(sponsorAccount) : Promise.resolve(undefined),
  feedReadings(),
]);
const now = Date.now();
const check: LiveCheck | undefined = liveUrl ? { status: liveStatus, staleTickMs: staleMs, historyLoadingMs: loadingMs } : undefined;
const watch = decide(prev, agents, now, check);
const checks = decideChecks(watch.state.checks ?? {}, { agentEthWei, sponsorYocto, feeds }, now, checksConfig);
const state = { ...watch.state, checks: checks.state };
const lines = [watch.message, ...checks.lines].filter((l): l is string => !!l);
const message = lines.length ? lines.join("\n") : undefined;
const live = watch.live;

let sent = false;
if (message && !dry) sent = await send(message);
// Keep the old state when a message could not be sent, so the next run tries again.
const keep = dry || (message !== undefined && !sent);
if (!keep) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state));
}
console.log(
  JSON.stringify({
    at: new Date(now).toISOString(),
    account,
    agents: agents?.length ?? null,
    status: state.status,
    failures: state.failures,
    message: message ?? null,
    sent,
    dry,
    validAgents: agents ? agents.filter(isValidEntry).length : null,
    live: live.verdict,
    tickAgeSec: live.tickAgeMs === undefined ? null : Math.round(live.tickAgeMs / 1000),
    staleTickSec: liveUrl ? staleMs / 1000 : null,
    statusFailures: state.statusFailures ?? 0,
    lastError: liveStatus?.lastError ?? null,
    historyLoading: liveStatus?.historyLoading ?? null,
    loadingSince: state.loadingSinceMs === undefined ? null : new Date(state.loadingSinceMs).toISOString(),
    agentEth: agentEthWei === undefined ? null : formatUnits(agentEthWei, 18, 6),
    sponsorNear: sponsorYocto === undefined ? null : formatUnits(sponsorYocto, 24, 3),
    feedAgeMin: Object.fromEntries(feeds.map((f) => [f.symbol, f.updatedAtSec === undefined ? null : Math.round((now / 1000 - f.updatedAtSec) / 60)])),
    staleFeeds: checks.state.staleFeeds ?? [],
  }),
);
