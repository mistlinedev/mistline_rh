// Same-origin proxy to NEAR AI Cloud for the copilot. It adds the API key and forwards only what the
// browser SDK needs for one model with end-to-end encryption: attestation reports, model metadata,
// response signatures and encrypted chat completions. Request and response bodies pass through byte
// for byte, because the SDK checks the model's signature over the exact bytes. The chat itself is
// encrypted to the attested model key in the browser, so this proxy only ever sees ciphertext.

export const UPSTREAM = "https://cloud-api.near.ai/v1/";
export const PREFIX = "/api/near-ai/v1/";
export const MODEL = "z-ai/glm-5.3-flash";
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_TOKENS = 4096;
const WINDOW_MS = 10 * 60_000;
const LIMITS = { chat: 30, read: 300 };
const FORWARD_HEADERS = [
  "accept",
  "content-type",
  "x-no-aliasing",
  "x-signing-algo",
  "x-client-pub-key",
  "x-model-pub-key",
  "x-encryption-version",
  "x-encrypt-all-fields",
];
const HEX64 = /^[0-9a-f]{64}$/i;
const REPORT_QUERY = new Set(["model", "provider", "nonce", "include_tls_fingerprint", "signing_algo", "signing_address"]);
const SIGNATURE_QUERY = new Set(["signing_algo"]);

/** Best-effort per-address counters. Each edge instance counts on its own. */
const buckets = new Map();

/**
 * The rate-limit bucket of an address: the IPv4 address itself, or the /64 prefix of an IPv6 address.
 * IPv6 is expanded first, because a compressed prefix such as 2001:db8:0:0:: would otherwise put the
 * interface bits into the key and give one /64 thousands of buckets.
 */
export function bucketOf(ip) {
  const v = String(ip ?? "").trim().toLowerCase();
  if (!v.includes(":")) return v;
  const mapped = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v.replace(/^::/, "0::"));
  if (mapped) return mapped[1];
  const [head, tail] = v.split("::");
  const hs = head ? head.split(":") : [];
  const ts = tail !== undefined && tail !== "" ? tail.split(":") : [];
  const groups = tail === undefined ? hs : [...hs, ...Array(Math.max(0, 8 - hs.length - ts.length)).fill("0"), ...ts];
  return groups
    .slice(0, 4)
    .map((g) => (g.replace(/^0+/, "") || "0"))
    .join(":");
}

function limited(ip, kind, now) {
  const key = `${kind}:${bucketOf(ip)}`;
  let b = buckets.get(key);
  if (!b || now - b.start > WINDOW_MS) {
    buckets.delete(key);
    b = { start: now, count: 0 };
    buckets.set(key, b);
    while (buckets.size > 10_000) buckets.delete(buckets.keys().next().value);
  }
  b.count++;
  return b.count > LIMITS[kind];
}

const HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "cache-control": "no-store",
};

function refuse(status, code, message) {
  return new Response(JSON.stringify({ error: { message, type: code, code } }), {
    status,
    headers: { ...HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}

function queryAllowed(url, allowed) {
  const seen = new Set();
  for (const k of url.searchParams.keys()) {
    // A repeated key could pass the check on its first value and reach upstream with another.
    if (!allowed.has(k) || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

/** Request options the copilot never sends, refused so the key cannot be spent on them. */
const REFUSED_OPTIONS = ["tools", "tool_choice", "functions", "function_call", "parallel_tool_calls", "stream_options", "logprobs", "top_logprobs"];
const isTokenCap = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_TOKENS;

/**
 * Handles one request under /api/near-ai/v1/. `apiKey` comes from the Pages secret in production
 * and from web/.dev.vars locally. Never logs bodies or the key.
 */
export async function handle(request, { apiKey, ip = "", fetch: send = fetch, now = Date.now() } = {}) {
  try {
    if (!apiKey) return refuse(503, "copilot_offline", "The copilot is not configured on this site");
    if (request.headers.get("sec-fetch-site") === "cross-site") return refuse(403, "cross_site", "Cross-site requests are refused");
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PREFIX)) return refuse(404, "not_found", "Unknown path");
    const path = url.pathname.slice(PREFIX.length);

    let kind;
    let body;
    if (request.method === "GET") {
      if (path === "attestation/report") {
        // No model means the Gateway's own report, which the SDK verifies first.
        const model = url.searchParams.get("model");
        if (!queryAllowed(url, REPORT_QUERY) || (model !== null && model !== MODEL)) return refuse(400, "bad_request", "Only the copilot model's reports are served");
      } else if (path === `model/${encodeURIComponent(MODEL)}`) {
        if ([...url.searchParams.keys()].length > 0) return refuse(400, "bad_request", "No query expected");
      } else if (/^signature\/[A-Za-z0-9_.:-]{6,200}$/.test(path)) {
        if (!queryAllowed(url, SIGNATURE_QUERY)) return refuse(400, "bad_request", "Unexpected query");
      } else {
        return refuse(404, "not_found", "Unknown path");
      }
      kind = "read";
    } else if (request.method === "POST" && path === "chat/completions") {
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
        return refuse(415, "bad_request", "JSON body required");
      }
      const origin = request.headers.get("origin");
      if (origin ? origin !== url.origin : request.headers.get("sec-fetch-site") !== "same-origin") {
        return refuse(403, "cross_site", "Same-origin requests only");
      }
      const h = (n) => request.headers.get(n) ?? "";
      // Only E2EE protocol v3 with every field encrypted: v3 binds each encrypted field to the reply
      // key, so neither this proxy nor anything between it and the model can swap the key and read
      // the answer. Version 2 is refused.
      if (
        h("x-encryption-version") !== "3" ||
        h("x-encrypt-all-fields") !== "true" ||
        h("x-signing-algo") !== "ed25519" ||
        !HEX64.test(h("x-client-pub-key")) ||
        !HEX64.test(h("x-model-pub-key"))
      ) {
        return refuse(400, "e2ee_required", "Only end-to-end encrypted chat is forwarded");
      }
      body = new Uint8Array(await request.arrayBuffer());
      if (body.byteLength > MAX_BODY_BYTES) return refuse(413, "too_large", "Request body too large");
      let parsed;
      try {
        parsed = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return refuse(400, "bad_request", "Body is not JSON");
      }
      if (parsed?.model !== MODEL) return refuse(400, "bad_request", "Only the copilot model is served");
      if (
        (parsed.stream !== undefined && parsed.stream !== false) ||
        (parsed.n ?? 1) !== 1 ||
        REFUSED_OPTIONS.some((k) => parsed[k] !== undefined) ||
        (parsed.max_completion_tokens !== undefined && !isTokenCap(parsed.max_completion_tokens)) ||
        (parsed.thinking_token_budget !== undefined && !isTokenCap(parsed.thinking_token_budget))
      ) {
        return refuse(400, "bad_request", "Unsupported request options");
      }
      if (!Number.isInteger(parsed.max_tokens) || parsed.max_tokens < 1 || parsed.max_tokens > MAX_TOKENS) {
        return refuse(400, "bad_request", `max_tokens must be 1 to ${MAX_TOKENS}`);
      }
      kind = "chat";
    } else {
      return refuse(405, "method_not_allowed", "Method not allowed");
    }

    if (limited(ip, kind, now)) return refuse(429, "rate_limited", "Too many copilot requests, try again in a few minutes");

    const headers = new Headers({ authorization: `Bearer ${apiKey}` });
    for (const name of FORWARD_HEADERS) {
      const v = request.headers.get(name);
      if (v !== null) headers.set(name, v);
    }
    const upstream = await send(`${UPSTREAM}${path}${url.search}`, { method: request.method, headers, body });
    const out = await upstream.arrayBuffer();
    const type = upstream.headers.get("content-type") ?? "";
    if (!type.toLowerCase().includes("application/json")) return refuse(502, "bad_gateway", `Upstream answered ${upstream.status} without JSON`);
    const passthrough = { ...HEADERS, "content-type": "application/json; charset=utf-8" };
    const gen = upstream.headers.get("x-generation-id");
    if (gen) passthrough["x-generation-id"] = gen;
    return new Response([204, 205, 304].includes(upstream.status) ? null : out, { status: upstream.status, headers: passthrough });
  } catch {
    return refuse(500, "proxy_error", "Copilot proxy error");
  }
}
