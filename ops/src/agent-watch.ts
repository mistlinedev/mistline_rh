// Decides when the agent watch alerts. Pure, so the timer script stays thin and this stays tested.
// An agent counts as online when the NEAR agent contract lists it with validity Valid and an
// attestation that has not run out (valid_until_ms in the future), and, when the watch knows the
// agent's /status URL, when that page answers and its trigger loop ticked recently. A listed entry
// alone proves nothing: the contract checks an agent only when that agent calls it, so a dead CVM
// stays listed until its attestation runs out (audit F-05). The watch alerts on a change between
// online and offline, once when the last valid attestation is about to run out, once after a run of
// failed NEAR reads and once per new trigger loop error, never on every run. When /status reports
// open orders that wait on their market's feed history (audit V6-02), the watch alerts once that
// has lasted longer than a threshold and once when it clears. The balance and feed checks of M3
// live in src/watch-checks.ts and keep their state under `checks`.

import { parseChecksState, type ChecksState } from "./watch-checks.ts";

export type WatchStatus = "online" | "offline" | "unknown";

export interface WatchState {
  status: WatchStatus;
  /** Consecutive runs whose NEAR read failed. */
  failures: number;
  /** valid_until_ms that the expiry warning was already sent for, so it is sent once per attestation. */
  warnedUntilMs?: number;
  /** Consecutive runs whose /status fetch failed, counted only when a status URL is set. */
  statusFailures?: number;
  /** The trigger loop error that was last alerted, so the same error is sent once. */
  lastError?: string;
  /** First run that saw open orders waiting on their feed history, cleared when none wait. */
  loadingSinceMs?: number;
  /** True once that wait was alerted, so the clear is sent once too. */
  loadingAlerted?: boolean;
  /** State of the M3 checks (src/watch-checks.ts). */
  checks?: ChecksState;
}

export interface AgentEntry {
  valid_until_ms: string | number;
  /** "Valid", or { "Invalid": [reasons] } (near-agent-contract/src/views.rs). Anything else is not valid. */
  validity?: unknown;
}

/** What the watch reads from the agent's public /status page. */
export interface LiveStatus {
  /** When the trigger loop last finished a tick, absent while it reports none. */
  lastTickAtMs?: number;
  /** The trigger loop's last error, absent when there is none. */
  lastError?: string;
  /** When the agent process started, used as a grace period before its first tick. */
  startedAtMs?: number;
  /** Open orders that wait on their market's round history, absent on an agent from before the count. */
  historyLoading?: number;
}

export interface LiveCheck {
  /** The parsed /status, or undefined when the fetch failed. */
  status: LiveStatus | undefined;
  /** A last tick older than this counts as a stalled agent. */
  staleTickMs: number;
  /** Orders may wait on their feed history this long before the watch alerts. Default DEFAULT_HISTORY_LOADING_MS. */
  historyLoadingMs?: number;
}

/** "off" when no status URL is set, "unsure" after a single failed fetch. */
export type LiveVerdict = "ok" | "down" | "unsure" | "off";

export interface LiveView {
  verdict: LiveVerdict;
  tickAgeMs?: number;
  reason?: string;
}

export interface Decision {
  state: WatchState;
  message?: string;
  /** What the /status check concluded, for the log line. */
  live: LiveView;
}

export const INITIAL_STATE: WatchState = { status: "unknown", failures: 0 };
/** Warn this long before the last valid attestation runs out. */
export const EXPIRY_WARNING_MS = 12 * 3_600_000;
/** Alert after this many failed reads in a row (5 minutes apart, so about 15 minutes). */
export const FAILURE_ALERT_RUNS = 3;
/** The agent counts as offline after this many failed /status fetches in a row. */
export const STATUS_FAILURE_RUNS = 2;
/** Default for STALE_TICK_SECONDS: a last tick older than this means the trigger loop is stalled. */
export const DEFAULT_STALE_TICK_MS = 180_000;
/** Default for HISTORY_LOADING_MINUTES. A fresh agent walks back 2,000 rounds per 5 second tick, so a healthy load is done well within it. */
export const DEFAULT_HISTORY_LOADING_MS = 600_000;

const formatUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/** True only for an entry the contract itself reports as Valid. */
export const isValidEntry = (a: AgentEntry) => a.validity === "Valid";

function judgeLive(prev: WatchState, check: LiveCheck | undefined, nowMs: number): { live: LiveView; statusFailures: number } {
  if (!check) return { live: { verdict: "off" }, statusFailures: 0 };
  if (!check.status) {
    const n = (prev.statusFailures ?? 0) + 1;
    if (n >= STATUS_FAILURE_RUNS) return { live: { verdict: "down", reason: `its /status did not answer ${n} times in a row` }, statusFailures: n };
    return { live: { verdict: "unsure" }, statusFailures: n };
  }
  const s = check.status;
  if (s.lastTickAtMs !== undefined) {
    const age = nowMs - s.lastTickAtMs;
    if (age > check.staleTickMs) return { live: { verdict: "down", tickAgeMs: age, reason: `its trigger loop last ticked ${formatAge(age)} ago` }, statusFailures: 0 };
    return { live: { verdict: "ok", tickAgeMs: age }, statusFailures: 0 };
  }
  // No tick yet. A process that just started gets one stale period for its first tick.
  if (s.startedAtMs !== undefined && nowMs - s.startedAtMs <= check.staleTickMs) return { live: { verdict: "ok" }, statusFailures: 0 };
  return { live: { verdict: "down", reason: "its /status reports no trigger loop tick" }, statusFailures: 0 };
}

/**
 * The next state and the message to send, if any. `agents` is undefined when the NEAR read failed.
 * `live` is undefined when no status URL is set, and then only the NEAR registry decides.
 * Offline needs one source that says so, online needs both.
 */
export function decide(prev: WatchState, agents: readonly AgentEntry[] | undefined, nowMs: number, live?: LiveCheck): Decision {
  const { live: liveView, statusFailures } = judgeLive(prev, live, nowMs);
  const failures = agents === undefined ? prev.failures + 1 : 0;

  let latest: number | undefined;
  let registry: "ok" | "down" | "unsure" = "unsure";
  if (agents !== undefined) {
    const validUntil = agents
      .filter(isValidEntry)
      .map((a) => Number(a.valid_until_ms))
      .filter((v) => Number.isFinite(v) && v > nowMs);
    latest = validUntil.length ? Math.max(...validUntil) : undefined;
    registry = latest !== undefined ? "ok" : "down";
  }
  const liveOk = liveView.verdict === "ok" || liveView.verdict === "off";
  const status: WatchStatus =
    registry === "down" || liveView.verdict === "down" ? "offline" : registry === "ok" && liveOk ? "online" : prev.status;

  const state: WatchState = { status, failures, warnedUntilMs: prev.warnedUntilMs, statusFailures };
  if (prev.checks) state.checks = prev.checks;
  // A failed fetch says nothing about the error, so the last alerted one is kept until a good read.
  const lastError = live?.status ? live.status.lastError : prev.lastError;
  if (lastError !== undefined) state.lastError = lastError;
  const lines: string[] = [];

  if (failures === FAILURE_ALERT_RUNS) {
    lines.push(`Mistline watch: could not read the NEAR agent contract ${failures} times in a row. The agent may be fine, check /verify.`);
  }
  if (status === "offline" && prev.status !== "offline") {
    const why: string[] = [];
    if (registry === "down") {
      const invalid = agents!.filter((a) => !isValidEntry(a)).length;
      why.push(`${agents!.length} registered, none with a valid attestation${invalid ? `, ${invalid} marked Invalid by the contract` : ""}`);
    }
    if (liveView.verdict === "down") why.push(liveView.reason!);
    lines.push(`Mistline watch: the agent is OFFLINE (${why.join(", ")}). Open orders wait in escrow until it is back. Do not post while it is down.`);
  }
  if (status === "online" && prev.status === "offline") {
    const tick = liveView.tickAgeMs !== undefined ? `, last trigger loop tick ${formatAge(liveView.tickAgeMs)} ago` : "";
    lines.push(`Mistline watch: the agent is back online, attestation valid until ${formatUtc(latest!)}${tick}.`);
  }
  if (latest !== undefined && latest - nowMs <= EXPIRY_WARNING_MS && prev.warnedUntilMs !== latest) {
    lines.push(`Mistline watch: the agent's attestation runs out at ${formatUtc(latest)}. Restart the CVM before then so it registers again.`);
    state.warnedUntilMs = latest;
  }
  const newError = live?.status?.lastError;
  if (newError !== undefined && newError !== prev.lastError) {
    lines.push(`Mistline watch: the agent's trigger loop reports an error: ${newError}`);
  }
  const loading = live?.status ? live.status.historyLoading : undefined;
  if (loading === undefined) {
    // A failed fetch or an older agent says nothing about the wait, so it is kept as it was.
    if (prev.loadingSinceMs !== undefined) state.loadingSinceMs = prev.loadingSinceMs;
    if (prev.loadingAlerted) state.loadingAlerted = true;
  } else if (loading > 0) {
    const since = prev.loadingSinceMs ?? nowMs;
    state.loadingSinceMs = since;
    if (prev.loadingAlerted) state.loadingAlerted = true;
    else if (nowMs - since >= (live!.historyLoadingMs ?? DEFAULT_HISTORY_LOADING_MS)) {
      const orders = loading === 1 ? "1 open order has" : `${loading} open orders have`;
      lines.push(
        `Mistline watch: ${orders} waited on the feed history of ${loading === 1 ? "its market" : "their markets"} for ${formatAge(nowMs - since)}. A trailing stop there cannot fire meanwhile. Check the agent log for "Feed history for" lines.`,
      );
      state.loadingAlerted = true;
    }
  } else if (prev.loadingAlerted) {
    const took = prev.loadingSinceMs === undefined ? "" : `, after ${formatAge(nowMs - prev.loadingSinceMs)}`;
    lines.push(`Mistline watch: no open order waits on its feed history any more${took}.`);
  }
  return lines.length ? { state, message: lines.join("\n"), live: liveView } : { state, live: liveView };
}

/** A time as ms since the epoch: a number in ms (or in seconds, below 1e11), a digit string or an ISO string. */
function toMs(v: unknown): number | undefined {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return undefined;
    return v < 1e11 ? v * 1000 : v;
  }
  if (typeof v !== "string" || !v.trim()) return undefined;
  const text = v.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return toMs(Number(text));
  const t = Date.parse(text);
  return Number.isFinite(t) ? t : undefined;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * Reads the agent's /status body. Takes lastTickAt and lastError under triggerLoop or at the top
 * level, and lastTickAt as ms or as an ISO string. Undefined when the body is not a JSON object,
 * which the watch counts as a failed fetch.
 */
export function parseLiveStatus(body: unknown): LiveStatus | undefined {
  const top = record(body);
  if (!top) return undefined;
  const loop = record(top.triggerLoop) ?? {};
  const out: LiveStatus = {};
  const tick = toMs(loop.lastTickAt ?? top.lastTickAt);
  if (tick !== undefined) out.lastTickAtMs = tick;
  const err = loop.lastError ?? top.lastError;
  if (typeof err === "string" && err.trim()) out.lastError = err.trim().replace(/\s+/g, " ").slice(0, 200);
  const started = toMs(top.startedAt);
  if (started !== undefined) out.startedAtMs = started;
  const loading = loop.historyLoading;
  if (typeof loading === "number" && Number.isInteger(loading) && loading >= 0) out.historyLoading = loading;
  return out;
}

/** STALE_TICK_SECONDS as ms, the default when unset. Throws on a value that is not a positive number. */
export function staleTickMs(env: string | undefined): number {
  if (env === undefined || env.trim() === "") return DEFAULT_STALE_TICK_MS;
  const s = Number(env);
  if (!Number.isFinite(s) || s <= 0) throw new Error(`STALE_TICK_SECONDS must be a positive number of seconds, got ${JSON.stringify(env)}`);
  return s * 1000;
}

/** HISTORY_LOADING_MINUTES as ms, the default when unset. Throws on a value that is not a positive number. */
export function historyLoadingMs(env: string | undefined): number {
  if (env === undefined || env.trim() === "") return DEFAULT_HISTORY_LOADING_MS;
  const m = Number(env);
  if (!Number.isFinite(m) || m <= 0) throw new Error(`HISTORY_LOADING_MINUTES must be a positive number of minutes, got ${JSON.stringify(env)}`);
  return m * 60_000;
}

/** Reads a saved state, falling back to the initial one on anything malformed. */
export function parseState(text: string | undefined): WatchState {
  try {
    const s = JSON.parse(text ?? "") as Partial<WatchState>;
    if (s.status !== "online" && s.status !== "offline" && s.status !== "unknown") return INITIAL_STATE;
    if (typeof s.failures !== "number" || !Number.isInteger(s.failures) || s.failures < 0) return INITIAL_STATE;
    const state: WatchState = { status: s.status, failures: s.failures };
    if (typeof s.warnedUntilMs === "number") state.warnedUntilMs = s.warnedUntilMs;
    if (typeof s.statusFailures === "number" && Number.isInteger(s.statusFailures) && s.statusFailures >= 0) state.statusFailures = s.statusFailures;
    if (typeof s.lastError === "string") state.lastError = s.lastError;
    if (typeof s.loadingSinceMs === "number" && Number.isFinite(s.loadingSinceMs)) state.loadingSinceMs = s.loadingSinceMs;
    if (s.loadingAlerted === true) state.loadingAlerted = true;
    const checks = parseChecksState(s.checks);
    if (checks) state.checks = checks;
    return state;
  } catch {
    return INITIAL_STATE;
  }
}
