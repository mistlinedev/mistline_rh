// Agent liveness in the browser (audit F-05 rest): the relay at /api/agent-status reads only the
// pinned status URL and passes on health numbers only, and the app calls an agent online only when
// it is a Valid registered agent whose trigger loop ticked recently.
import { test } from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error plain JS module shared with the Pages Function
import { ATTEMPTS, EDGE_SECONDS, handle, MAX_BODY_BYTES, pickHealth, statusUrlOf } from "../src/agent-status/relay.mjs";
import { agentLabel, answered, judgeAgent, readRelay, STALE_TICK_MS, watching, type RelayReading } from "../src/lib/liveness.ts";
import { orderStatus, STATUS_OPEN } from "../src/lib/status.ts";

const APP = "55133b3f2647fb2eeee5dd64aa931483c566ca11";
const URL_OK = `https://${APP}-3140.dstack-pha1-prod5.phala.network/status`;
const AGENT = "303885d68d676d5570086706d09384c6e8e86ec7cd3ab41fdf2e7f06baa8ddfc";
const NOW = Date.parse("2026-12-02T14:04:21.949Z");
const CHAIN_NOW = BigInt(Math.floor(NOW / 1000));
const EXPIRY = CHAIN_NOW + 86_400n;

/** The live /status body of 2026-12-02 14:04 UTC, as the CVM served it. */
const LIVE_BODY = {
  agentAccountId: AGENT,
  agentContractId: "veilstop-agent-tee-fe2d65.testnet",
  mode: "tee",
  chainId: 46630,
  evmAddress: "0x33bdE2dA8e28817D8AbbB816285C8DAc9712fc93",
  evmBalanceWei: "1949562949021000",
  orderPublicKey: "0x94636af06c94c6c70fbe58ac37f9cda3fadda2764e65fcae40de9a0b9a5d5612",
  orderKeyVersion: 2,
  orderKeyVersions: [1, 2],
  orderKeyRefreshError: null,
  signatureBudget: { window_start_ms: "1796211396576", used: 0, max: 120 },
  deployment: { escrow: "0x6fec7a7e0C5f8d3827fA21Bf556792A7C7e4e2A8", markets: ["TSLA", "AMZN", "PLTR", "AMD"], store: "supabase" },
  sessionPolicy: "always",
  triggerLoop: { ticks: 1798, lastTickAt: "2026-12-02T14:04:18.980Z", lastError: null, openOrders: 0, ordersWithKeys: 0, executed: 2, failedAttempts: 0, sendsPausedUntil: null },
  registration: { validUntil: "2026-12-09T11:24:04.352Z", nextAttemptAt: "2026-12-05T23:24:25.043Z", failures: 0, lastError: null },
  startedAt: "2026-12-02T11:23:22.722Z",
  at: "2026-12-02T14:04:21.949Z",
};

function upstream(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  };
  return { calls, fetch };
}

const get = (path = "/api/agent-status") => new Request(`https://mistline.tech${path}`);
const jsonOf = async (r: Response) => JSON.parse(await r.text());

test("statusUrlOf takes only a Phala gateway URL for port 3140 with the pinned app id", () => {
  assert.equal(statusUrlOf({ tee: { statusUrl: URL_OK, appId: APP } }), URL_OK);
  assert.equal(statusUrlOf({ tee: { statusUrl: URL_OK } }), URL_OK, "no app id pinned: the shape alone");
  const bad = [
    `http://${APP}-3140.dstack-pha1-prod5.phala.network/status`,
    `https://${APP}-3141.dstack-pha1-prod5.phala.network/status`,
    `https://${APP}-3140.dstack-pha1-prod5.phala.network/status?x=1`,
    `https://${APP}-3140.dstack-pha1-prod5.phala.network/status#x`,
    `https://${APP}-3140.dstack-pha1-prod5.phala.network:8443/status`,
    `https://${APP}-3140.dstack-pha1-prod5.phala.network/`,
    `https://${APP}-3140.dstack-pha1-prod5.phala.network.evil.example/status`,
    `https://user@${APP}-3140.dstack-pha1-prod5.phala.network/status`,
    `https://evil.example/${APP}-3140.dstack-pha1-prod5.phala.network/status`,
    `https://${APP.slice(1)}-3140.dstack-pha1-prod5.phala.network/status`,
    `https://169.254.169.254/status`,
  ];
  for (const url of bad) assert.equal(statusUrlOf({ tee: { statusUrl: url } }), undefined, url);
  assert.equal(statusUrlOf({ tee: { statusUrl: URL_OK, appId: "0".repeat(40) } }), undefined, "another CVM's app id");
  assert.equal(statusUrlOf({ tee: {} }), undefined);
  assert.equal(statusUrlOf(undefined), undefined);
});

test("relay: fetches only the pinned URL, whatever the request asks for, and serves health only", async () => {
  const u = upstream(() => new Response(JSON.stringify(LIVE_BODY), { status: 200, headers: { "content-type": "application/json" } }));
  const r = await handle(get("/api/agent-status?url=https://evil.example/&target=169.254.169.254"), { statusUrl: URL_OK, fetch: u.fetch, now: () => NOW });
  assert.equal(r.status, 200);
  assert.equal(u.calls.length, 1);
  assert.equal(u.calls[0].url, URL_OK);
  assert.equal(u.calls[0].init.redirect, "manual", "a redirect is never followed");
  assert.equal(r.headers.get("cache-control"), `public, max-age=${EDGE_SECONDS}`);
  assert.equal(r.headers.get("access-control-allow-origin"), null, "no CORS, so other sites cannot use the relay");
  const body = await jsonOf(r);
  assert.deepEqual(body, {
    configured: true,
    reachable: true,
    fetchedAt: new Date(NOW).toISOString(),
    agentAccountId: AGENT,
    mode: "tee",
    startedAt: "2026-12-02T11:23:22.722Z",
    statusAt: "2026-12-02T14:04:21.949Z",
    triggerLoop: true,
    lastTickAt: "2026-12-02T14:04:18.980Z",
    ticks: 1798,
    loopError: false,
    validUntil: "2026-12-09T11:24:04.352Z",
    tickAgeMs: 2969,
  });
  // Nothing about orders, keys, balances or addresses passes, even as an aggregate.
  const text = JSON.stringify(body);
  for (const leak of ["openOrders", "ordersWithKeys", "executed", "orderPublicKey", "evmBalanceWei", "0x33bd", "signatureBudget", "TSLA", "escrow", "supabase"]) {
    assert.ok(!text.includes(leak), leak);
  }
});

test("relay: free text from the agent never passes, fields are rebuilt", () => {
  const h = pickHealth({
    agentAccountId: "<script>alert(1)</script>",
    mode: "root",
    startedAt: "order 7 crossed 380",
    at: 42,
    triggerLoop: { lastTickAt: "not a time", ticks: -1, lastError: "order 7 at 380 failed" },
    registration: { validUntil: { $gt: 1 } },
  });
  assert.deepEqual(h, { statusAt: "1970-01-01T00:00:00.042Z", triggerLoop: true, loopError: true });
  assert.equal(JSON.stringify(h).includes("380"), false, "the error text is reduced to a flag");
  assert.equal(pickHealth([1, 2]), undefined);
  assert.equal(pickHealth(null), undefined);
  assert.deepEqual(pickHealth({ agentAccountId: "mistline-agent.testnet" }), { agentAccountId: "mistline-agent.testnet", triggerLoop: false });
});

test("relay: the scan catch-up flag of audit F9-01 passes as a boolean only, the ids never do", () => {
  const loop = { ticks: 3, lastTickAt: "2026-12-03T08:00:00.000Z", lastError: null };
  const behind = pickHealth({ triggerLoop: { ...loop, scan: { nextOrderId: "50002", top: "50002", backfillDownTo: "47502", backfillLeft: "47501", caughtUp: false } } });
  assert.equal(behind?.caughtUp, false);
  assert.equal(JSON.stringify(behind).includes("47502"), false);
  assert.equal(pickHealth({ triggerLoop: { ...loop, scan: { caughtUp: true } } })?.caughtUp, true);
  assert.equal("caughtUp" in (pickHealth({ triggerLoop: { ...loop, scan: { caughtUp: "yes" } } }) ?? {}), false);
  assert.equal("caughtUp" in (pickHealth({ triggerLoop: loop }) ?? {}), false, "an older agent without scan");
});

test("relay: a dead or odd agent is reported unreachable with a short reason, never relayed", async () => {
  const cases: Array<[() => Response | Promise<Response>, string]> = [
    [() => new Response("bad gateway", { status: 502 }), "http 502"],
    [() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }), "redirect"],
    [() => new Response("<html>login</html>", { status: 200 }), "not json"],
    [() => new Response("[]", { status: 200 }), "not json"],
    [() => new Response("x".repeat(MAX_BODY_BYTES + 1), { status: 200 }), "too large"],
    [() => new Response("{}", { status: 200, headers: { "content-length": String(10 * MAX_BODY_BYTES) } }), "too large"],
    [
      () => {
        throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
      },
      "timeout",
    ],
    [
      () => {
        throw new TypeError("fetch failed");
      },
      "network",
    ],
  ];
  for (const [respond, reason] of cases) {
    const r = await handle(get(), { statusUrl: URL_OK, fetch: upstream(respond).fetch, now: () => NOW });
    assert.equal(r.status, 200, reason);
    assert.deepEqual(await jsonOf(r), { configured: true, reachable: false, reason, fetchedAt: new Date(NOW).toISOString() });
  }
});

test("relay: one timeout or network error is retried, an HTTP error is not", async () => {
  let n = 0;
  const flaky = upstream(() => {
    if (n++ === 0) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    return new Response(JSON.stringify(LIVE_BODY), { status: 200 });
  });
  const r = await jsonOf(await handle(get(), { statusUrl: URL_OK, fetch: flaky.fetch, now: () => NOW }));
  assert.equal(r.reachable, true);
  assert.equal(flaky.calls.length, 2);
  const dead = upstream(() => {
    throw new TypeError("fetch failed");
  });
  assert.equal((await jsonOf(await handle(get(), { statusUrl: URL_OK, fetch: dead.fetch, now: () => NOW }))).reason, "network");
  assert.equal(dead.calls.length, ATTEMPTS, "bounded, never more than two fetches per request");
  const http = upstream(() => new Response("down", { status: 503 }));
  await handle(get(), { statusUrl: URL_OK, fetch: http.fetch, now: () => NOW });
  assert.equal(http.calls.length, 1);
});

test("relay: no pinned URL is a 404 and fetches nothing, other methods are refused", async () => {
  const u = upstream(() => new Response("{}"));
  const none = await handle(get(), { statusUrl: undefined, fetch: u.fetch });
  assert.equal(none.status, 404);
  assert.deepEqual(await jsonOf(none), { configured: false });
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const r = await handle(new Request("https://mistline.tech/api/agent-status", { method }), { statusUrl: URL_OK, fetch: u.fetch });
    assert.equal(r.status, 405, method);
  }
  assert.equal(u.calls.length, 0);
});

// The browser side.
const registry = (validity: unknown = "Valid", account = AGENT, until = NOW + 86_400_000) => [{ account_id: account, valid_until_ms: String(until), validity }];
const reading = (overrides: Record<string, unknown> = {}): RelayReading =>
  ({ configured: true, reachable: true, fetchedAt: new Date(NOW).toISOString(), agentAccountId: AGENT, startedAt: "2026-12-02T11:23:22.722Z", statusAt: new Date(NOW).toISOString(), triggerLoop: true, tickAgeMs: 3_000, ...overrides }) as RelayReading;

test("online: a Valid registered agent whose loop ticked recently", () => {
  const l = judgeAgent(registry(), reading(), NOW + 10_000);
  assert.equal(l.state, "online");
  assert.equal(l.tickAgeMs, 13_000, "tick age on the agent's clock plus the time since the relay read it");
  assert.equal(l.liveChecked, true);
  assert.deepEqual(agentLabel(l), { tone: "done", text: "Agent online, last tick 13 s ago" });
  assert.equal(orderStatus(STATUS_OPEN, EXPIRY, CHAIN_NOW, undefined, watching(l)).detail, "Watching the trigger");
});

test("F-05: a dead CVM with a valid attestation is offline, not online", () => {
  const dead: RelayReading = { configured: true, reachable: false, reason: "http 502", fetchedAt: new Date(NOW).toISOString() };
  const l = judgeAgent(registry(), dead, NOW);
  assert.equal(l.state, "offline");
  assert.equal(l.reason, "The agent's status page does not answer");
  assert.deepEqual(agentLabel(l), { tone: "wait", text: "Agent offline, orders wait in escrow" });
  assert.equal(orderStatus(STATUS_OPEN, EXPIRY, CHAIN_NOW, undefined, watching(l)).detail, "The agent is offline, so the order waits in escrow");
});

test("stalled: the agent answers but its loop has not ticked for three minutes", () => {
  const l = judgeAgent(registry(), reading({ tickAgeMs: STALE_TICK_MS + 1 }), NOW);
  assert.equal(l.state, "stalled");
  assert.deepEqual(agentLabel(l), { tone: "warn", text: "Agent stalled, last tick 3 min ago, orders wait" });
  assert.equal(orderStatus(STATUS_OPEN, EXPIRY, CHAIN_NOW, undefined, watching(l)).detail, "The agent has stalled, so the order waits in escrow");
  assert.equal(judgeAgent(registry(), reading({ tickAgeMs: STALE_TICK_MS }), NOW).state, "online", "exactly at the limit still counts");
  assert.equal(judgeAgent(registry(), reading({ triggerLoop: false, tickAgeMs: undefined }), NOW).state, "stalled", "no trigger loop at all");
  // No tick yet: a fresh process gets one stale period.
  const fresh = reading({ tickAgeMs: undefined, startedAt: new Date(NOW - 60_000).toISOString() });
  assert.equal(judgeAgent(registry(), fresh, NOW).state, "online");
  const old = reading({ tickAgeMs: undefined, startedAt: new Date(NOW - STALE_TICK_MS - 1).toISOString() });
  assert.equal(judgeAgent(registry(), old, NOW).state, "stalled");
});

test("a reading that sits in a cache, or a visitor's clock far ahead, adds at most a minute", () => {
  assert.equal(judgeAgent(registry(), reading({ tickAgeMs: 3_000 }), NOW + 3_600_000).tickAgeMs, 63_000);
  assert.equal(judgeAgent(registry(), reading({ tickAgeMs: 3_000 }), NOW - 3_600_000).tickAgeMs, 3_000, "a clock behind adds nothing");
});

test("an answering agent that is not a Valid registered agent counts as offline", () => {
  assert.equal(judgeAgent(registry(), reading({ agentAccountId: "f".repeat(64) }), NOW).state, "offline", "a clone at the pinned URL");
  assert.equal(judgeAgent(registry(), reading({ agentAccountId: undefined }), NOW).state, "offline");
  const mixed = [...registry({ Invalid: ["InvalidMeasurements"] }), ...registry("Valid", "e".repeat(64))];
  assert.equal(judgeAgent(mixed, reading(), NOW).state, "offline", "the answering agent's own entry is Invalid");
  assert.equal(judgeAgent(registry("Valid", AGENT, NOW - 1), reading(), NOW).state, "offline", "its attestation ran out");
});

test("the registry still decides when it has no valid agent, and while things load", () => {
  assert.equal(judgeAgent([], reading(), NOW).state, "offline");
  assert.equal(judgeAgent(registry({ Invalid: ["ExpiredAttestation"] }), reading(), NOW).state, "offline");
  assert.equal(judgeAgent(undefined, reading(), NOW).state, "checking");
  const loading = judgeAgent(registry(), undefined, NOW);
  assert.equal(loading.state, "checking");
  assert.equal(watching(loading), undefined);
  assert.equal(orderStatus(STATUS_OPEN, EXPIRY, CHAIN_NOW, undefined, watching(loading)).detail, "In escrow, checking the agent");
});

test("a site without a pinned URL, or a failed relay, falls back to the registry alone", () => {
  const unconfigured = judgeAgent(registry(), "unconfigured", NOW);
  assert.equal(unconfigured.state, "online");
  assert.equal(unconfigured.liveChecked, false);
  assert.deepEqual(agentLabel(unconfigured), { tone: "done", text: "Attested agent online" });
  const failed = judgeAgent(registry(), "unreadable", NOW);
  assert.equal(failed.state, "online");
  assert.equal(failed.liveChecked, false);
  assert.equal(judgeAgent([], "unreadable", NOW).state, "offline");
});

test("readRelay: parses the relay, 404 is unconfigured, anything else throws", async () => {
  const respond = (body: string, status = 200, type = "application/json") => (async () => new Response(body, { status, headers: { "content-type": type } })) as unknown as typeof fetch;
  assert.equal(await readRelay(respond('{"configured":false}', 404)), "unconfigured");
  const ok = await readRelay(respond(JSON.stringify({ configured: true, reachable: true, tickAgeMs: 5 })));
  assert.equal(answered(ok)?.tickAgeMs, 5);
  assert.equal(answered(await readRelay(respond(JSON.stringify({ configured: true, reachable: false })))), undefined);
  await assert.rejects(readRelay(respond("<html>", 200, "text/html")), /HTTP 200/);
  await assert.rejects(readRelay(respond("oops", 500)), /HTTP 500/);
  await assert.rejects(readRelay(respond('{"configured":true}')), /unknown body/);
});

test("the relay's real answer for the live agent reads as online on the page", async () => {
  const u = upstream(() => new Response(JSON.stringify(LIVE_BODY), { status: 200 }));
  const relayed = await jsonOf(await handle(get(), { statusUrl: URL_OK, fetch: u.fetch, now: () => NOW }));
  const l = judgeAgent(registry(), relayed, NOW + 5_000);
  assert.equal(l.state, "online");
  assert.equal(agentLabel(l).text, "Agent online, last tick 8 s ago");
});
