// Cloudflare Pages Function for /api/agent-status. The rules live in src/agent-status/relay.mjs.
// The one upstream URL comes from the deployment data bundled at build time, never from the request.
// Answers are the same for every visitor and stay in the edge cache for 15 seconds.
import { EDGE_SECONDS, handle, PATH, statusUrlOf } from "../../src/agent-status/relay.mjs";
import deployment from "../../src/generated/deployment.json";

const STATUS_URL = statusUrlOf(deployment);

export async function onRequest({ request, waitUntil }) {
  const cache = caches.default;
  // One cache entry whatever the query string, so a cache buster cannot reach the agent.
  const key = new Request(new URL(request.url).origin + PATH, { method: "GET" });
  if (request.method === "GET" || request.method === "HEAD") {
    const hit = await cache.match(key);
    if (hit) return request.method === "HEAD" ? new Response(null, hit) : hit;
  }
  const res = await handle(request, { statusUrl: STATUS_URL });
  if (request.method === "GET" && res.status === 200) {
    const stored = new Response(res.clone().body, res);
    stored.headers.set("cache-control", `public, max-age=${EDGE_SECONDS}`);
    waitUntil(cache.put(key, stored));
  }
  return request.method === "HEAD" ? new Response(null, res) : res;
}
