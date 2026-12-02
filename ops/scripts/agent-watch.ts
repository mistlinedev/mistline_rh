// Agent watch: one pass per call, run every 5 minutes by a systemd timer on the VPS during the public
// testnet. Reads get_agents from the NEAR agent contract (a public view call, no key) and, when
// STATUS_URL is set, the agent's public /status page, and sends a Telegram message only when something
// changed (see src/agent-watch.ts). Depends only on Node, so the VPS needs no build and no npm install.
//   node --experimental-strip-types --no-warnings scripts/agent-watch.ts          one pass
//   ... scripts/agent-watch.ts --dry      decide and print, sends nothing and keeps the state
// Env: AGENT_CONTRACT_ID (default from DEPLOYMENT_FILE agentTee.contractId), DEPLOYMENT_FILE,
// WATCH_STATE_FILE (default ~/.local/state/mistline-agent-watch.json), TELEGRAM_BOT_TOKEN,
// TELEGRAM_CHAT_ID, STATUS_URL (optional, the CVM's /status), STALE_TICK_SECONDS (default 180).
// The token is read from the environment and never printed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { decide, isValidEntry, parseLiveStatus, parseState, staleTickMs, type AgentEntry, type LiveCheck, type LiveStatus } from "../src/agent-watch.ts";

const RPC_URLS = ["https://archival-rpc.testnet.fastnear.com", "https://rpc.testnet.fastnear.com", "https://rpc.testnet.near.org"];
const STATUS_TIMEOUT_MS = 10_000;
const dry = process.argv.includes("--dry");

function contractId(): string {
  if (process.env.AGENT_CONTRACT_ID) return process.env.AGENT_CONTRACT_ID;
  const file = process.env.DEPLOYMENT_FILE ?? new URL("../../deployments/robinhood-testnet.json", import.meta.url).pathname;
  const id = JSON.parse(readFileSync(file, "utf8"))?.agentTee?.contractId;
  if (typeof id !== "string") throw new Error(`no agentTee.contractId in ${file}`);
  return id;
}

async function getAgents(account: string): Promise<AgentEntry[] | undefined> {
  const args = Buffer.from("{}").toString("base64");
  for (const url of RPC_URLS) {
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
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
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
const [agents, liveStatus] = await Promise.all([getAgents(account), liveUrl ? getStatus(liveUrl) : Promise.resolve(undefined)]);
const now = Date.now();
const check: LiveCheck | undefined = liveUrl ? { status: liveStatus, staleTickMs: staleMs } : undefined;
const { state, message, live } = decide(prev, agents, now, check);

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
  }),
);
