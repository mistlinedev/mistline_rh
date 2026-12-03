// Refuses a deploy before the envelope upload rollout is done. The site no longer inserts into
// Supabase directly, it posts to /api/envelopes, and that Function answers 503 (upload_offline)
// until the database functions, the token digests and the Pages variables and secrets are in place.
// A deploy before then would break order creation on the live site.
//
// The owner confirms steps 1 to 4 of the envelope upload rollout once, in one of two ways:
//   - <repo>/.local/rollout.json (git ignores .local) containing {"envelopeUploadLive": true}
//   - ENVELOPE_UPLOAD_LIVE=1 in the deploy shell
// ROLLOUT_FILE can point at another marker file. No network call is made, the marker is the
// owner's statement that the steps are done. Run by `npm run deploy` after the build and leak check.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MARKER = join(here, "..", "..", ".local", "rollout.json");

export const REFUSAL = [
  "upload check: the envelope upload rollout is not confirmed, refusing to deploy.",
  "This bundle sends orders through /api/envelopes, which answers 503 until the rollout is done,",
  "so a deploy now would break order creation on the live site.",
  "Do steps 1 to 4 of the envelope upload rollout:",
  "database functions, token digests, then SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_EDGE_TOKEN",
  "and EDGE_HMAC_KEY on the Pages project. Then confirm with .local/rollout.json containing",
  '{"envelopeUploadLive": true}, or ENVELOPE_UPLOAD_LIVE=1 for this deploy.',
].join("\n");

/**
 * Answers { ok: true, via } when the rollout is confirmed, else { ok: false, reason }. `read` loads
 * a file as text and throws when it is missing, so tests pass a stub.
 */
export function uploadReady({ env = process.env, marker = env.ROLLOUT_FILE || DEFAULT_MARKER, read = (p) => readFileSync(p, "utf8") } = {}) {
  if (env.ENVELOPE_UPLOAD_LIVE === "1") return { ok: true, via: "ENVELOPE_UPLOAD_LIVE" };
  let text;
  try {
    text = read(marker);
  } catch {
    return { ok: false, reason: `no marker at ${marker}` };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${marker} is not JSON` };
  }
  if (value && typeof value === "object" && value.envelopeUploadLive === true) return { ok: true, via: marker };
  return { ok: false, reason: `${marker} does not set "envelopeUploadLive": true` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = uploadReady();
  if (r.ok) {
    console.log(`upload check: rollout confirmed (${r.via})`);
  } else {
    console.error(`${REFUSAL}\n(${r.reason})`);
    process.exit(1);
  }
}
