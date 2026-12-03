// Cloudflare Pages Function for /api/near-ai/v1/*. The rules live in src/near-ai/proxy.mjs, which the
// local test server uses too. The NEAR AI key is a Pages secret: NEAR_AI_API_KEY on testnet,
// NEAR_AI_API_KEY_MAINNET on a mainnet build (apiKeyFor). With SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_EDGE_TOKEN and EDGE_HMAC_KEY set, chats are also counted in the database (dbLimiter).
import { dbConfig } from "../../../src/edge/db.mjs";
import { apiKeyFor, dbLimiter, handle } from "../../../src/near-ai/proxy.mjs";
import deployment from "../../../src/generated/deployment.json";

export const onRequest = ({ request, env }) => {
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  const db = dbConfig(env);
  return handle(request, {
    apiKey: apiKeyFor(env, deployment.chainId),
    ip,
    limiter: db ? dbLimiter(db, ip) : undefined,
    siteHosts: env.SITE_HOSTS,
  });
};
