// The copilot proxy's Cloudflare rate-limit rule, kept as code (web/cloudflare/copilot-rate-limit.json).
// It goes into the zone's http_ratelimit entry point ruleset through the Rulesets API, created or
// updated in place by its ref, so running it twice changes nothing.
//
//   node scripts/cf-rate-limit.mjs            prints the rule and the call it would make, no network
//   node scripts/cf-rate-limit.mjs --check    reads the zone and prints the plan (needs the token)
//   node scripts/cf-rate-limit.mjs --apply    writes the rule (needs the token)
//
// CLOUDFLARE_API_TOKEN needs Zone WAF edit on the zone. CLOUDFLARE_ZONE_ID is the site's zone.
// The rule only sees requests to the zone's hostnames, not the pages.dev one, so set SITE_HOSTS on
// the Pages project as well.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const PHASE = "http_ratelimit";

export const rulePath = join(dirname(fileURLToPath(import.meta.url)), "..", "cloudflare", "copilot-rate-limit.json");

/** Reads the rule and checks the limits a Free plan zone accepts. Throws on a rule it would refuse. */
export function loadRule(path = rulePath) {
  const rule = JSON.parse(readFileSync(path, "utf8"));
  if (typeof rule.ref !== "string" || !rule.ref) throw new Error("rule needs a ref");
  if (!/\/api\/near-ai\//.test(rule.expression)) throw new Error("rule must match the copilot proxy path");
  const rl = rule.ratelimit ?? {};
  if (JSON.stringify(rl.characteristics) !== JSON.stringify(["cf.colo.id", "ip.src"])) throw new Error("Free plan counts by IP only");
  if (rl.period !== 10 || rl.mitigation_timeout !== 10) throw new Error("Free plan allows a 10 s period and timeout only");
  if (!Number.isInteger(rl.requests_per_period) || rl.requests_per_period < 1) throw new Error("requests_per_period must be a positive integer");
  return rule;
}

/**
 * The API call that brings the zone to `rule`. `entrypoint` is the current http_ratelimit entry
 * point ruleset, or undefined when the zone has none yet.
 */
export function planRule(zoneId, entrypoint, rule) {
  if (!entrypoint) {
    return { method: "PUT", path: `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`, body: { rules: [rule] } };
  }
  const existing = (entrypoint.rules ?? []).find((r) => r.ref === rule.ref);
  if (existing) {
    return { method: "PATCH", path: `/zones/${zoneId}/rulesets/${entrypoint.id}/rules/${existing.id}`, body: rule };
  }
  return { method: "POST", path: `/zones/${zoneId}/rulesets/${entrypoint.id}/rules`, body: rule };
}

async function call(token, method, path, body, send) {
  const res = await send(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** Reads the entry point ruleset, plans, and applies the plan when `apply` is true. */
export async function run({ token, zoneId, apply, rule = loadRule(), fetch: send = fetch }) {
  const got = await call(token, "GET", `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`, undefined, send);
  if (got.status !== 200 && got.status !== 404) throw new Error(`reading the entry point failed with HTTP ${got.status}`);
  const plan = planRule(zoneId, got.status === 200 ? got.json.result : undefined, rule);
  if (!apply) return { plan, applied: false };
  const done = await call(token, plan.method, plan.path, plan.body, send);
  if (done.status < 200 || done.status >= 300 || done.json?.success === false) {
    throw new Error(`${plan.method} ${plan.path} failed with HTTP ${done.status}: ${JSON.stringify(done.json?.errors ?? [])}`);
  }
  return { plan, applied: true };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const rule = loadRule();
  const apply = process.argv.includes("--apply");
  const check = apply || process.argv.includes("--check");
  if (!check) {
    console.log("Dry run, no network. The rule:");
    console.log(JSON.stringify(rule, null, 2));
    console.log(`It goes into the zone's ${PHASE} entry point (PUT when the zone has none, else POST or PATCH by ref "${rule.ref}").`);
    console.log("Run with --check to read the zone, --apply to write it.");
  } else {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const zoneId = process.env.CLOUDFLARE_ZONE_ID;
    if (!token || !zoneId) {
      console.error("Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID");
      process.exit(1);
    }
    const { plan, applied } = await run({ token, zoneId, apply, rule });
    console.log(`${applied ? "Applied" : "Would send"}: ${plan.method} ${plan.path}`);
  }
}
