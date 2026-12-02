// Cloudflare Pages Function for /api/near-ai/v1/*. The rules live in src/near-ai/proxy.mjs, which the
// local test server uses too. NEAR_AI_API_KEY is a Pages secret.
import { handle } from "../../../src/near-ai/proxy.mjs";

export const onRequest = ({ request, env }) =>
  handle(request, { apiKey: env.NEAR_AI_API_KEY, ip: request.headers.get("cf-connecting-ip") ?? "" });
