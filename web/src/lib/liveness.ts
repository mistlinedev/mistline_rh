// Whether an agent is actually watching orders (audit F-05). The NEAR registry only says an agent
// registered with a valid attestation, and the contract checks an agent only when it calls, so a dead
// CVM stays listed for days. The agent's own /status, read through the site's relay
// (web/src/agent-status/relay.mjs), says whether its trigger loop still ticks. Online needs both.
import { agentOnline, type AgentListing, type Tone } from "./status.ts";

/** A last tick older than this means the trigger loop is stalled. Same default as the VPS watch. */
export const STALE_TICK_MS = 180_000;
/** The relay caches 15 s and the agent caches /status 15 s, so a reading can be this old on arrival. */
export const MAX_READING_AGE_MS = 60_000;

/**
 * What /api/agent-status answers (see relay.mjs), "unconfigured" for a site without a pinned URL, or
 * "unreadable" when the relay itself failed (a Cloudflare error says nothing about the agent).
 */
export type RelayReading =
  | "unconfigured"
  | "unreadable"
  | { configured: true; reachable: false; reason?: string; fetchedAt?: string }
  | {
      configured: true;
      reachable: true;
      fetchedAt?: string;
      agentAccountId?: string;
      mode?: string;
      startedAt?: string;
      statusAt?: string;
      triggerLoop?: boolean;
      lastTickAt?: string;
      ticks?: number;
      loopError?: boolean;
      validUntil?: string;
      tickAgeMs?: number;
    };

export type AgentState = "checking" | "online" | "stalled" | "offline";

export interface AgentLiveness {
  state: AgentState;
  /** How long ago the trigger loop last ticked, when known. */
  tickAgeMs?: number;
  /** Plain words for the state, no order data. */
  reason: string;
  /** False when the site has no pinned status URL and only the registry decides (the old rule). */
  liveChecked: boolean;
}

interface RegistryEntry extends AgentListing {
  account_id?: string;
}

/** Reads the relay. Throws on a network error or an answer that is not the relay's, never on a dead agent. */
export async function readRelay(fetchImpl: typeof fetch = fetch): Promise<RelayReading> {
  const res = await fetchImpl("/api/agent-status", { headers: { accept: "application/json" } });
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 404) return "unconfigured";
  if (!res.ok || !type.includes("application/json")) throw new Error(`agent status relay answered HTTP ${res.status}`);
  const body = (await res.json()) as RelayReading;
  if (typeof body !== "object" || body === null || body.configured !== true || typeof body.reachable !== "boolean") throw new Error("agent status relay sent an unknown body");
  return body;
}

export function formatTickAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/**
 * The agent's state from the registry and the relay reading.
 * - checking: the registry has not loaded, or the relay has not answered yet (or failed).
 * - offline: no Valid registry entry, or the status page does not answer, or the agent that answers
 *   is not a Valid registered agent.
 * - stalled: the agent answers but its trigger loop last ticked more than STALE_TICK_MS ago, or
 *   it reports no loop at all.
 * - online: a Valid registered agent whose loop ticked recently.
 * A site without a pinned status URL, or a relay that failed, falls back to the registry alone
 * (liveChecked false), which is the rule before the relay existed.
 */
export function judgeAgent(registry: readonly RegistryEntry[] | undefined, relay: RelayReading | undefined, nowMs: number): AgentLiveness {
  const registered = agentOnline(registry, nowMs);
  if (registered === undefined) return { state: "checking", reason: "Reading the NEAR agent contract", liveChecked: false };
  if (!registered) return { state: "offline", reason: "No agent with a valid attestation is registered", liveChecked: relay !== "unconfigured" };
  if (relay === "unconfigured") return { state: "online", reason: "Attested agent registered, its status page is not published for this site", liveChecked: false };
  if (relay === "unreadable") return { state: "online", reason: "Attested agent registered, its last tick could not be read just now", liveChecked: false };
  if (relay === undefined) return { state: "checking", reason: "Asking the agent for its last tick", liveChecked: false };
  if (!relay.reachable) return { state: "offline", reason: "The agent's status page does not answer", liveChecked: true };
  const valid = registry!.filter((a) => a.validity === "Valid" && Number(a.valid_until_ms) > nowMs).map((a) => a.account_id);
  if (!relay.agentAccountId || !valid.includes(relay.agentAccountId)) {
    return { state: "offline", reason: "The agent that answers is not a registered agent with a valid attestation", liveChecked: true };
  }
  if (!relay.triggerLoop) return { state: "stalled", reason: "The agent runs without its trigger loop", liveChecked: true };
  // Age on the agent's clock when the relay fetched it, plus how long ago the relay fetched it.
  const fetched = relay.fetchedAt ? Date.parse(relay.fetchedAt) : Number.NaN;
  const sinceFetch = Number.isFinite(fetched) ? Math.min(Math.max(0, nowMs - fetched), MAX_READING_AGE_MS) : 0;
  if (relay.tickAgeMs === undefined) {
    const started = relay.startedAt ? Date.parse(relay.startedAt) : Number.NaN;
    const at = relay.statusAt ? Date.parse(relay.statusAt) : Number.NaN;
    if (Number.isFinite(started) && Number.isFinite(at) && at - started <= STALE_TICK_MS) {
      return { state: "online", reason: "The agent just started, its first tick is due", liveChecked: true };
    }
    return { state: "stalled", reason: "The agent reports no trigger loop tick", liveChecked: true };
  }
  const tickAgeMs = relay.tickAgeMs + sinceFetch;
  if (tickAgeMs > STALE_TICK_MS) {
    return { state: "stalled", tickAgeMs, reason: `The trigger loop last ticked ${formatTickAge(tickAgeMs)} ago`, liveChecked: true };
  }
  return { state: "online", tickAgeMs, reason: `Last tick ${formatTickAge(tickAgeMs)} ago`, liveChecked: true };
}

/** The reading when the agent answered, else undefined. */
export function answered(r: RelayReading | undefined): Extract<RelayReading, { reachable: true }> | undefined {
  return typeof r === "object" && r.reachable ? r : undefined;
}

/** For orderStatus: true when watched, "stalled" or false when not, undefined while checking. */
export function watching(l: AgentLiveness): boolean | "stalled" | undefined {
  if (l.state === "checking") return undefined;
  if (l.state === "stalled") return "stalled";
  return l.state === "online";
}

/** The agent pill on /app and the landing chip: a tone and a few words, the tick age when known. */
export function agentLabel(l: AgentLiveness): { tone: Tone; text: string } {
  switch (l.state) {
    case "checking":
      return { tone: "muted", text: "Checking the agent" };
    case "offline":
      return { tone: "wait", text: "Agent offline, orders wait in escrow" };
    case "stalled":
      return { tone: "warn", text: l.tickAgeMs !== undefined ? `Agent stalled, last tick ${formatTickAge(l.tickAgeMs)} ago, orders wait` : "Agent stalled, orders wait" };
    case "online":
      return { tone: "done", text: l.tickAgeMs !== undefined ? `Agent online, last tick ${formatTickAge(l.tickAgeMs)} ago` : "Attested agent online" };
  }
}
