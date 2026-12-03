// Cloudflare Pages Function for /api/envelopes (audit F-12). The rules live in
// src/envelopes/upload.mjs. SUPABASE_URL and SUPABASE_ANON_KEY are plain variables,
// SUPABASE_EDGE_TOKEN (database credential) and EDGE_HMAC_KEY (bucket key, never sent to the
// database) are Pages secrets, SITE_HOSTS is optional. Without all four the
// Function answers 503.
import { dbConfig } from "../../src/edge/db.mjs";
import { handle } from "../../src/envelopes/upload.mjs";
import deployment from "../../src/generated/deployment.json";

const DEPLOYMENT = { chainId: deployment.chainId, escrow: deployment.escrow };

export const onRequest = ({ request, env }) =>
  handle(request, {
    db: dbConfig(env),
    deployment: DEPLOYMENT,
    ip: request.headers.get("cf-connecting-ip") ?? "",
    siteHosts: env.SITE_HOSTS,
  });
