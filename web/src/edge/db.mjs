// Shared helpers for the Pages Functions that talk to the Supabase database: a PostgREST RPC call,
// the keyed network and owner buckets the database counts uploads and chats by, and the host allow
// list. The buckets are keyed with EDGE_HMAC_KEY, a secret of its own that is never sent to the
// database. The edge token (SUPABASE_EDGE_TOKEN) is only the database credential.
// Plain JS, so the Functions and the Node tests load the same file.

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

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * HMAC-SHA256 of `label:bucket` under `secret`, as 64 lowercase hex characters. The database only
 * ever sees this value, never the address, and without the secret it cannot be turned back into one.
 */
export function networkKey(secret, label, ip) {
  return hmacHex(secret, `${label}:${bucketOf(ip)}`);
}

/**
 * The owner bucket of an upload: HMAC-SHA256 of chain id, owner address (lowercased) and network
 * bucket under `secret`. The database counts the per owner limit by this value, so a caller can
 * only ever fill the allowance of an address on its own network, never on someone else's.
 */
export function ownerKey(secret, chainId, owner, ip) {
  return hmacHex(secret, `upload-owner:${chainId}:${String(owner).toLowerCase()}:${bucketOf(ip)}`);
}

/**
 * True when `SITE_HOSTS` (a comma list) is unset or names the request's host. Set on production so
 * the Functions do not answer on the pages.dev host, where the zone's rate-limit rule does not run.
 */
export function hostAllowed(request, siteHosts) {
  const list = String(siteHosts ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return true;
  return list.includes(new URL(request.url).hostname.toLowerCase());
}

/**
 * The database settings a Function needs, or undefined when any is missing, so the Function fails
 * closed. `hmacKey` (EDGE_HMAC_KEY) keys the buckets and stays in the Function, `token`
 * (SUPABASE_EDGE_TOKEN) is the only secret sent to the database.
 */
export function dbConfig(env) {
  const url = env?.SUPABASE_URL;
  const anonKey = env?.SUPABASE_ANON_KEY;
  const token = env?.SUPABASE_EDGE_TOKEN;
  const hmacKey = env?.EDGE_HMAC_KEY;
  if (!url || !anonKey || !token || !hmacKey) return undefined;
  return { url: String(url).replace(/\/+$/, ""), anonKey: String(anonKey), token: String(token), hmacKey: String(hmacKey) };
}

/**
 * Calls a PostgREST function with the anon key. Answers the HTTP status and the parsed JSON body
 * (undefined when the body is not JSON). Throws on a network error or after `timeoutMs`.
 */
export async function rpc(db, name, args, { fetch: send = fetch, timeoutMs = 8000 } = {}) {
  const res = await send(`${db.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: db.anonKey, authorization: `Bearer ${db.anonKey}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { status: res.status, body };
}
