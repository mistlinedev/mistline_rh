// Cloudflare Pages Function for /api/earnings/<SYMBOL>. The rules live in src/earnings/source.mjs.
// Answers are the same for every visitor, so they are kept in the edge cache for six hours.
import { handle, symbolsOf } from "../../../src/earnings/source.mjs";
import deployment from "../../../src/generated/deployment.json";

const SYMBOLS = symbolsOf(deployment);
const EDGE_SECONDS = 6 * 3600;

export async function onRequest({ request, waitUntil }) {
  const cache = caches.default;
  const key = new Request(new URL(request.url).origin + new URL(request.url).pathname, { method: "GET" });
  if (request.method === "GET") {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const res = await handle(request, { symbols: SYMBOLS });
  if (res.status === 200) {
    const stored = new Response(res.clone().body, res);
    stored.headers.set("cache-control", `public, max-age=${EDGE_SECONDS}`);
    waitUntil(cache.put(key, stored));
  }
  return res;
}
