import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-expect-error plain JS ops script
import { loadRule, planRule, run } from "../scripts/cf-rate-limit.mjs";
// @ts-expect-error plain JS module shared with the Pages Function
import { PREFIX } from "../src/near-ai/proxy.mjs";

test("the stored rule matches the copilot proxy path and fits a Free plan zone", () => {
  const rule = loadRule();
  assert.equal(rule.ref, "mistline_copilot_proxy");
  assert.ok(rule.expression.includes(`"${PREFIX.replace("v1/", "")}"`), "the expression names the proxy path");
  assert.equal(rule.action, "block");
  assert.deepEqual(rule.ratelimit, { characteristics: ["cf.colo.id", "ip.src"], period: 10, requests_per_period: 20, mitigation_timeout: 10 });
});

test("loadRule refuses a rule a Free plan zone would reject or that misses the path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cf-rule-"));
  const base = loadRule();
  const bad = [
    { ...base, expression: '(http.request.uri.path contains "/api/other/")' },
    { ...base, ratelimit: { ...base.ratelimit, period: 60 } },
    { ...base, ratelimit: { ...base.ratelimit, characteristics: ["ip.src"] } },
    { ...base, ref: "" },
  ];
  for (const [i, rule] of bad.entries()) {
    const p = join(dir, `r${i}.json`);
    await writeFile(p, JSON.stringify(rule));
    assert.throws(() => loadRule(p), Error, `case ${i}`);
  }
});

test("planRule creates the entry point, adds the rule, or updates it in place by ref", () => {
  const rule = loadRule();
  assert.deepEqual(planRule("z1", undefined, rule), { method: "PUT", path: "/zones/z1/rulesets/phases/http_ratelimit/entrypoint", body: { rules: [rule] } });
  assert.deepEqual(planRule("z1", { id: "rs", rules: [{ id: "other", ref: "x" }] }, rule), { method: "POST", path: "/zones/z1/rulesets/rs/rules", body: rule });
  assert.deepEqual(planRule("z1", { id: "rs", rules: [{ id: "r9", ref: "mistline_copilot_proxy" }] }, rule), { method: "PATCH", path: "/zones/z1/rulesets/rs/rules/r9", body: rule });
});

test("run only reads unless apply is set, and surfaces API errors", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const fetch = (status: number, result: unknown, writeStatus = 200) => async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method) });
    if (init.method === "GET") return new Response(JSON.stringify({ success: status === 200, result }), { status });
    return new Response(JSON.stringify({ success: writeStatus === 200, errors: writeStatus === 200 ? [] : [{ message: "no" }] }), { status: writeStatus });
  };
  const checked = await run({ token: "t", zoneId: "z1", apply: false, fetch: fetch(404, null) });
  assert.equal(checked.applied, false);
  assert.equal(checked.plan.method, "PUT");
  assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  calls.length = 0;
  const applied = await run({ token: "t", zoneId: "z1", apply: true, fetch: fetch(200, { id: "rs", rules: [] }) });
  assert.equal(applied.applied, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    "GET https://api.cloudflare.com/client/v4/zones/z1/rulesets/phases/http_ratelimit/entrypoint",
    "POST https://api.cloudflare.com/client/v4/zones/z1/rulesets/rs/rules",
  ]);
  await assert.rejects(run({ token: "t", zoneId: "z1", apply: true, fetch: fetch(200, { id: "rs", rules: [] }, 403) }), /failed with HTTP 403/);
  await assert.rejects(run({ token: "t", zoneId: "z1", apply: false, fetch: fetch(401, null) }), /HTTP 401/);
});
