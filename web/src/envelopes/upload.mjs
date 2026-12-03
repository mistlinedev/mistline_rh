// Envelope upload for /api/envelopes (audit F-12). The browser posts one sealed order leg here
// instead of inserting into Supabase with the public anon key. This handler checks the shape and
// size, refuses rows for another chain or escrow, applies a first per-isolate limit, then calls the
// token-gated public.upload_envelope, which counts per network and per owner in the database and
// inserts the row. The agent reads the table exactly as before.
//
// It never logs or echoes the envelope. Only ciphertext reaches it, the trigger stays in the tab.

import { hostAllowed, networkKey, ownerKey, rpc } from "../edge/db.mjs";

export const PATH = "/api/envelopes";
export const MAX_BODY_BYTES = 4096;
/** Mirrors ENVELOPE_VERSION, SUITE_ID and MAX_ORDER_KEY_VERSION in packages/shared/src/encryption.ts (checked by a test). */
export const ENVELOPE_VERSION = 1;
export const SUITE_ID = "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305";
export const MAX_KEY_VERSION = 64;
/** The sealed payload is a few hundred bytes, this leaves room and still bounds a row. */
export const MAX_CT_BYTES = 1024;
const MIN_CT_BYTES = 17;

const ROW_KEYS = new Set(["chainId", "escrow", "owner", "commitment", "envelope"]);
const ENVELOPE_KEYS = new Set(["v", "suite", "enc", "ct", "kv"]);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ENC = /^0x[0-9a-f]{64}$/;
const HEX = /^0x(?:[0-9a-f]{2})+$/;

/** First filter per edge isolate, so a flood is refused before it reaches the database. */
const ISOLATE_WINDOW_MS = 10 * 60_000;
const ISOLATE_LIMIT = 30;
const buckets = new Map();

function isolateLimited(key, now) {
  let b = buckets.get(key);
  if (!b || now - b.start > ISOLATE_WINDOW_MS) {
    buckets.delete(key);
    b = { start: now, count: 0 };
    buckets.set(key, b);
    while (buckets.size > 10_000) buckets.delete(buckets.keys().next().value);
  }
  b.count++;
  return b.count > ISOLATE_LIMIT;
}

const HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
};

function answer(status, body) {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}
const refuse = (status, code, message) => answer(status, { error: { code, message } });

/**
 * Checks one upload against the deployment and returns the row to insert (addresses and the
 * commitment lowercased), or a reason string.
 */
export function parseUpload(value, deployment) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Body is not an object";
  if (Object.keys(value).some((k) => !ROW_KEYS.has(k))) return "Unexpected field";
  const { chainId, escrow, owner, commitment, envelope } = value;
  if (chainId !== deployment.chainId) return "Wrong chain";
  if (typeof escrow !== "string" || escrow.toLowerCase() !== String(deployment.escrow).toLowerCase()) return "Wrong escrow";
  if (typeof owner !== "string" || !ADDRESS.test(owner) || /^0x0{40}$/.test(owner)) return "Bad owner";
  if (typeof commitment !== "string" || !BYTES32.test(commitment) || /^0x0{64}$/.test(commitment)) return "Bad commitment";
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return "Bad envelope";
  if (Object.keys(envelope).some((k) => !ENVELOPE_KEYS.has(k))) return "Unexpected envelope field";
  if (envelope.v !== ENVELOPE_VERSION || envelope.suite !== SUITE_ID) return "Unknown envelope version";
  if (typeof envelope.enc !== "string" || !ENC.test(envelope.enc)) return "Bad envelope enc";
  if (typeof envelope.ct !== "string" || !HEX.test(envelope.ct)) return "Bad envelope ct";
  const ctBytes = (envelope.ct.length - 2) / 2;
  if (ctBytes < MIN_CT_BYTES || ctBytes > MAX_CT_BYTES) return "Envelope ct size out of range";
  if (envelope.kv !== undefined && (!Number.isInteger(envelope.kv) || envelope.kv < 1 || envelope.kv > MAX_KEY_VERSION)) return "Bad key version";
  const clean = { v: envelope.v, suite: envelope.suite, enc: envelope.enc, ct: envelope.ct };
  if (envelope.kv !== undefined) clean.kv = envelope.kv;
  return {
    chainId,
    escrow: escrow.toLowerCase(),
    owner: owner.toLowerCase(),
    commitment: commitment.toLowerCase(),
    envelope: clean,
  };
}

/**
 * Reads the body as a stream and stops as soon as it passes `max` bytes, cancelling the rest, so a
 * chunked body without Content-Length is never buffered past the cap. Answers the bytes, or
 * undefined when the body is over the cap.
 */
export async function readCapped(request, max) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Handles one request to /api/envelopes. `db` is { url, anonKey, token, hmacKey } from dbConfig,
 * undefined when the site has no store configured or any of the four is missing (503, fail
 * closed). `deployment` is { chainId, escrow }.
 */
export async function handle(request, { db, deployment, ip = "", siteHosts, fetch: send = fetch, now = Date.now() } = {}) {
  try {
    if (!hostAllowed(request, siteHosts)) return refuse(404, "not_found", "Unknown host");
    const url = new URL(request.url);
    if (url.pathname !== PATH) return refuse(404, "not_found", "Unknown path");
    if (request.method !== "POST") return refuse(405, "method_not_allowed", "Method not allowed");
    if (!db || !db.token || !db.hmacKey) return refuse(503, "upload_offline", "Order uploads are not configured on this site");
    const origin = request.headers.get("origin");
    if (origin ? origin !== url.origin : request.headers.get("sec-fetch-site") !== "same-origin") {
      return refuse(403, "cross_site", "Same-origin requests only");
    }
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return refuse(415, "bad_request", "JSON body required");
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES) return refuse(413, "too_large", "Request body too large");
    const body = await readCapped(request, MAX_BODY_BYTES);
    if (!body) return refuse(413, "too_large", "Request body too large");
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return refuse(400, "bad_request", "Body is not JSON");
    }
    const row = parseUpload(parsed, deployment);
    if (typeof row === "string") return refuse(400, "bad_request", row);

    const ipKey = await networkKey(db.hmacKey, "upload", ip);
    if (isolateLimited(ipKey, now)) return refuse(429, "rate_limited", "Too many uploads from this network, try again later");

    const res = await rpc(
      db,
      "upload_envelope",
      {
        p_token: db.token,
        p_ip_bucket: ipKey,
        p_owner_bucket: await ownerKey(db.hmacKey, row.chainId, row.owner, ip),
        p_chain_id: row.chainId,
        p_escrow: row.escrow,
        p_owner: row.owner,
        p_commitment: row.commitment,
        p_envelope: row.envelope,
      },
      { fetch: send },
    );
    if (res.status === 200 && res.body === "ok") return answer(201, { ok: true });
    if (res.status === 200 && res.body === "rate_limited") return refuse(429, "rate_limited", "Too many uploads from this network or for this address, try again later");
    if (res.status === 200 && res.body === "bad_request") return refuse(400, "bad_request", "Upload refused by the store");
    if (res.status === 400) return refuse(400, "bad_request", "Upload refused by the store");
    return refuse(502, "store_error", "The order store did not accept the upload");
  } catch {
    return refuse(502, "store_error", "The order store did not accept the upload");
  }
}
