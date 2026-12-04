// Agent liveness for the browser, served by the Pages Function at /api/agent-status (audit F-05).
// The agent's /status page lives on the CVM behind Phala's gateway and sends no CORS headers, so the
// browser cannot read it. This relay fetches exactly one URL, the STATUS_URL pinned in the site's
// deployment data at sync time (tee.statusUrl), and nothing the request says can change it, so it is
// no open proxy. It passes on health numbers only (when the trigger loop last ticked, which agent
// account answers, when the process started), never anything about an order. Visitors' addresses
// never reach the CVM, and the edge cache keeps the agent at one fetch per location per 15 seconds.

export const PATH = "/api/agent-status";
export const EDGE_SECONDS = 15;
export const TIMEOUT_MS = 4_000;
/** Fetches per request. A timeout or network error is tried once more, since a single gateway blip would read as a dead agent. */
export const ATTEMPTS = 2;
/** The agent's /status body is about 1 KB. Anything far larger is not that page. */
export const MAX_BODY_BYTES = 16_384;

/** https://<40 hex app id>-3140.dstack-<gateway>.phala.network/status, nothing else. */
const STATUS_URL = /^https:\/\/([0-9a-f]{40})-3140\.dstack-[a-z0-9]+(?:-[a-z0-9]+)*\.phala\.network\/status$/;
const ACCOUNT = /^(?:[0-9a-f]{64}|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:testnet|near))$/;

/**
 * The pinned status URL from deployment.json, or undefined when none is pinned or it is not a
 * Phala gateway URL for the agent's port. When the deployment names the CVM's app id, the URL must
 * carry that app id.
 */
export function statusUrlOf(deployment) {
  const url = deployment?.tee?.statusUrl;
  if (typeof url !== "string") return undefined;
  const m = STATUS_URL.exec(url);
  if (!m) return undefined;
  const appId = deployment?.tee?.appId;
  if (appId !== undefined && appId !== m[1]) return undefined;
  return url;
}

/** An ISO time normalised through Date, or undefined. Free text from the agent never passes through. */
function isoTime(value) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

const record = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);

/**
 * The public subset of the agent's /status body. Every field is checked and rebuilt, so the relay
 * can only ever serve times, a count, an account id, a mode and two flags.
 */
export function pickHealth(body) {
  const top = record(body);
  if (!top) return undefined;
  const loop = record(top.triggerLoop);
  const registration = record(top.registration);
  const out = {};
  if (typeof top.agentAccountId === "string" && ACCOUNT.test(top.agentAccountId)) out.agentAccountId = top.agentAccountId;
  if (top.mode === "tee" || top.mode === "local") out.mode = top.mode;
  const startedAt = isoTime(top.startedAt);
  if (startedAt) out.startedAt = startedAt;
  const statusAt = isoTime(top.at);
  if (statusAt) out.statusAt = statusAt;
  out.triggerLoop = Boolean(loop);
  if (loop) {
    const lastTickAt = isoTime(loop.lastTickAt);
    if (lastTickAt) out.lastTickAt = lastTickAt;
    if (Number.isSafeInteger(loop.ticks) && loop.ticks >= 0) out.ticks = loop.ticks;
    out.loopError = typeof loop.lastError === "string" && loop.lastError.trim() !== "";
    // Audit F9-01: false while a fresh agent still backfills older order ids. Only the flag passes.
    const scan = record(loop.scan);
    if (scan && typeof scan.caughtUp === "boolean") out.caughtUp = scan.caughtUp;
  }
  const validUntil = isoTime(registration?.validUntil);
  if (validUntil) out.validUntil = validUntil;
  // Tick age on the agent's own clock, so the visitor's clock does not matter.
  if (out.lastTickAt && out.statusAt) out.tickAgeMs = Math.max(0, Date.parse(out.statusAt) - Date.parse(out.lastTickAt));
  return out;
}

const json = (status, body, seconds) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${seconds}`,
      "x-content-type-options": "nosniff",
    },
  });

/**
 * Reads a response body up to `max` bytes, undefined when it is longer. The body is streamed and the
 * read is cancelled once it passes `max`, so a body without content-length is never read whole.
 */
export async function readCapped(res, max) {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    buf.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/**
 * Answers GET and HEAD with the agent's health, fetched from `statusUrl` only. 404 when the site has
 * no pinned URL, 200 with reachable false when the agent does not answer properly (that is a fact
 * about the agent, not a relay failure).
 */
export async function handle(request, { statusUrl, fetch: fetchImpl = fetch, now = Date.now, timeoutMs = TIMEOUT_MS } = {}) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD", "x-content-type-options": "nosniff" } });
  }
  if (!statusUrl) return json(404, { configured: false }, 300);
  const fetchedAt = new Date(now()).toISOString();
  const down = (reason) => json(200, { configured: true, reachable: false, reason, fetchedAt }, EDGE_SECONDS);
  let res;
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await fetchImpl(statusUrl, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (attempt >= ATTEMPTS) return down(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network");
    }
  }
  if (res.status >= 300 && res.status < 400) return down("redirect");
  if (!res.ok) return down(`http ${res.status}`);
  const text = await readCapped(res, MAX_BODY_BYTES).catch(() => undefined);
  if (text === undefined) return down("too large");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return down("not json");
  }
  const health = pickHealth(body);
  if (!health) return down("not json");
  return json(200, { configured: true, reachable: true, fetchedAt, ...health }, EDGE_SECONDS);
}
