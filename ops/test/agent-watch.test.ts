import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decide,
  DEFAULT_STALE_TICK_MS,
  EXPIRY_WARNING_MS,
  FAILURE_ALERT_RUNS,
  INITIAL_STATE,
  parseLiveStatus,
  parseState,
  staleTickMs,
  type LiveStatus,
  type WatchState,
} from "../src/agent-watch.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const agent = (validForMs: number) => ({ valid_until_ms: String(NOW + validForMs), validity: "Valid" });
const live = (status: LiveStatus | undefined) => ({ status, staleTickMs: DEFAULT_STALE_TICK_MS });

test("alerts once when the agent goes offline and once when it comes back", () => {
  let s: WatchState = { status: "online", failures: 0 };
  let r = decide(s, [agent(-1)], NOW);
  assert.equal(r.state.status, "offline");
  assert.match(r.message ?? "", /OFFLINE \(1 registered, none with a valid attestation\)/);
  s = r.state;
  r = decide(s, [], NOW);
  assert.equal(r.message, undefined, "no repeat while it stays offline");
  r = decide(r.state, [agent(5 * DAY)], NOW);
  assert.equal(r.state.status, "online");
  assert.match(r.message ?? "", /back online, attestation valid until 2026-12-06 12:00 UTC/);
  assert.equal(decide(r.state, [agent(5 * DAY)], NOW).message, undefined, "no repeat while it stays online");
});

test("the first run after a restart alerts if the agent is offline, stays quiet if it is online", () => {
  assert.match(decide(INITIAL_STATE, [], NOW).message ?? "", /OFFLINE/);
  assert.equal(decide(INITIAL_STATE, [agent(5 * DAY)], NOW).message, undefined);
});

test("warns once before the last valid attestation runs out", () => {
  const latest = agent(EXPIRY_WARNING_MS - HOUR);
  const r = decide({ status: "online", failures: 0 }, [agent(HOUR), latest], NOW);
  assert.match(r.message ?? "", /attestation runs out at 2026-12-01 23:00 UTC/);
  assert.equal(r.state.warnedUntilMs, NOW + EXPIRY_WARNING_MS - HOUR);
  assert.equal(decide(r.state, [agent(HOUR), latest], NOW + 60_000).message, undefined, "sent once per attestation");
  assert.equal(decide({ status: "online", failures: 0 }, [agent(EXPIRY_WARNING_MS + HOUR)], NOW).message, undefined);
});

test("failed reads alert once after a run of failures and keep the last known status", () => {
  let s: WatchState = { status: "online", failures: 0 };
  for (let i = 1; i < FAILURE_ALERT_RUNS; i++) {
    const r = decide(s, undefined, NOW);
    assert.equal(r.message, undefined);
    s = r.state;
  }
  const r = decide(s, undefined, NOW);
  assert.match(r.message ?? "", /could not read the NEAR agent contract 3 times/);
  assert.equal(r.state.status, "online");
  assert.equal(decide(r.state, undefined, NOW).message, undefined, "no repeat on the fourth failure");
  assert.equal(decide(r.state, [agent(5 * DAY)], NOW).state.failures, 0, "a good read resets the count");
});

test("a malformed state file starts over instead of throwing", () => {
  assert.deepEqual(parseState(undefined), INITIAL_STATE);
  assert.deepEqual(parseState("{nope"), INITIAL_STATE);
  assert.deepEqual(parseState('{"status":"sleeping","failures":0}'), INITIAL_STATE);
  assert.deepEqual(parseState('{"status":"online","failures":2,"warnedUntilMs":5}'), { status: "online", failures: 2, warnedUntilMs: 5 });
  assert.deepEqual(parseState('{"status":"offline","failures":0,"statusFailures":1,"lastError":"boom"}'), { status: "offline", failures: 0, statusFailures: 1, lastError: "boom" });
  assert.deepEqual(parseState('{"status":"online","failures":0,"statusFailures":-1,"lastError":7}'), { status: "online", failures: 0 }, "bad new fields are dropped");
});

// F-05 regression (was audits/poc/f05-agent-online-is-not-liveness.test.ts, which passed on the weak rule).

test("F-05: an entry the contract marks Invalid is not online, even with time left on its attestation", () => {
  const invalid = { valid_until_ms: String(NOW + 5 * DAY), validity: { Invalid: ["InvalidMeasurements"] } };
  const r = decide({ status: "online", failures: 0 }, [invalid], NOW);
  assert.equal(r.state.status, "offline");
  assert.match(r.message ?? "", /OFFLINE \(1 registered, none with a valid attestation, 1 marked Invalid by the contract\)/);
  assert.equal(decide({ status: "online", failures: 0 }, [{ valid_until_ms: String(NOW + 5 * DAY) }], NOW).state.status, "offline", "no validity field is not Valid");
  assert.equal(decide({ status: "online", failures: 0 }, [invalid, agent(2 * DAY)], NOW).state.status, "online", "one Valid entry is enough");
});

test("F-05: a dead CVM alerts within two runs once the watch reads /status", () => {
  const registeredAt = NOW;
  const getAgents = [{ account_id: "9c4417a3", valid_until_ms: String(registeredAt + 7 * DAY), validity: "Valid" }];
  const diedAt = registeredAt + HOUR;
  let watch: WatchState = { status: "online", failures: 0 };
  const messages: { at: number; text: string }[] = [];
  for (let now = diedAt; now < registeredAt + 7 * DAY + HOUR; now += 5 * 60_000) {
    // The CVM is gone, so its /status does not answer. get_agents keeps listing it as Valid.
    const r = decide(watch, getAgents, now, live(undefined));
    watch = r.state;
    if (r.message) messages.push({ at: now, text: r.message });
  }
  assert.ok(messages.length > 0);
  assert.ok(messages[0].at - diedAt <= 5 * 60_000, `first alert ${(messages[0].at - diedAt) / 60_000} min after the CVM died`);
  assert.match(messages[0].text, /OFFLINE \(its \/status did not answer 2 times in a row\)/);
  assert.equal(messages.filter((m) => /OFFLINE/.test(m.text)).length, 1, "offline is sent once");
});

test("F-05: a stalled trigger loop makes the watch alert once its last tick is older than the threshold", () => {
  const getAgents = [agent(5 * DAY)];
  const stalledAt = NOW;
  let watch: WatchState = { status: "online", failures: 0 };
  const messages: { at: number; text: string }[] = [];
  for (let now = stalledAt; now < stalledAt + DAY; now += 5 * 60_000) {
    // The process still serves /status, but the loop stopped ticking at stalledAt.
    const r = decide(watch, getAgents, now, live({ lastTickAtMs: stalledAt, startedAtMs: stalledAt - HOUR }));
    watch = r.state;
    if (r.message) messages.push({ at: now, text: r.message });
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].at, stalledAt + 5 * 60_000, "the first run past 180 s alerts");
  assert.match(messages[0].text, /OFFLINE \(its trigger loop last ticked 5 min ago\)/);
  const back = decide(watch, getAgents, stalledAt + DAY, live({ lastTickAtMs: stalledAt + DAY - 4_000 }));
  assert.equal(back.state.status, "online");
  assert.match(back.message ?? "", /back online, attestation valid until .*, last trigger loop tick 4 s ago\./);
});

test("one failed /status fetch changes nothing, the second marks the agent offline", () => {
  const online: WatchState = { status: "online", failures: 0 };
  const first = decide(online, [agent(5 * DAY)], NOW, live(undefined));
  assert.equal(first.message, undefined);
  assert.equal(first.state.status, "online");
  assert.equal(first.state.statusFailures, 1);
  assert.equal(first.live.verdict, "unsure");
  const recovered = decide(first.state, [agent(5 * DAY)], NOW, live({ lastTickAtMs: NOW - 5_000 }));
  assert.equal(recovered.message, undefined);
  assert.equal(recovered.state.statusFailures, 0, "a good fetch resets the count");
  const second = decide(first.state, [agent(5 * DAY)], NOW, live(undefined));
  assert.equal(second.state.status, "offline");
  assert.equal(second.live.verdict, "down");
  // From unknown, a single failed fetch with a good registry stays unknown and sends nothing.
  assert.equal(decide(INITIAL_STATE, [agent(5 * DAY)], NOW, live(undefined)).state.status, "unknown");
});

test("a fresh tick keeps the agent online, a lost NEAR read cannot hide a stalled loop", () => {
  const ok = decide({ status: "online", failures: 0 }, [agent(5 * DAY)], NOW, live({ lastTickAtMs: NOW - 10_000 }));
  assert.equal(ok.message, undefined);
  assert.equal(ok.live.tickAgeMs, 10_000);
  const r = decide({ status: "online", failures: 0 }, undefined, NOW, live({ lastTickAtMs: NOW - 10 * 60_000 }));
  assert.equal(r.state.status, "offline");
  assert.match(r.message ?? "", /OFFLINE \(its trigger loop last ticked 10 min ago\)/);
  assert.equal(r.state.failures, 1, "the NEAR failure still counts toward the three reads rule");
});

test("a just started agent gets one threshold for its first tick", () => {
  const fresh = decide({ status: "online", failures: 0 }, [agent(5 * DAY)], NOW, live({ startedAtMs: NOW - 60_000 }));
  assert.equal(fresh.state.status, "online");
  const old = decide({ status: "online", failures: 0 }, [agent(5 * DAY)], NOW, live({ startedAtMs: NOW - HOUR }));
  assert.equal(old.state.status, "offline");
  assert.match(old.message ?? "", /reports no trigger loop tick/);
  assert.equal(decide({ status: "online", failures: 0 }, [agent(5 * DAY)], NOW, live({})).state.status, "offline");
});

test("a trigger loop error alerts once per new error and does not mark the agent offline", () => {
  const getAgents = [agent(5 * DAY)];
  let r = decide({ status: "online", failures: 0 }, getAgents, NOW, live({ lastTickAtMs: NOW - 1_000, lastError: "HTTP request failed" }));
  assert.equal(r.state.status, "online");
  assert.match(r.message ?? "", /trigger loop reports an error: HTTP request failed/);
  r = decide(r.state, getAgents, NOW, live({ lastTickAtMs: NOW - 1_000, lastError: "HTTP request failed" }));
  assert.equal(r.message, undefined, "same error, no repeat");
  r = decide(r.state, getAgents, NOW, live(undefined));
  assert.equal(r.state.lastError, "HTTP request failed", "a failed fetch keeps the last error");
  r = decide(r.state, getAgents, NOW, live({ lastTickAtMs: NOW - 1_000, lastError: "HTTP request failed" }));
  assert.equal(r.message, undefined);
  r = decide(r.state, getAgents, NOW, live({ lastTickAtMs: NOW - 1_000 }));
  assert.equal(r.state.lastError, undefined, "a clean tick clears it");
  r = decide(r.state, getAgents, NOW, live({ lastTickAtMs: NOW - 1_000, lastError: "HTTP request failed" }));
  assert.match(r.message ?? "", /reports an error/, "the error coming back alerts again");
});

test("parseLiveStatus reads the agent's /status in the shapes it may take", () => {
  // agent/src/index.ts today: triggerLoop is LoopStatus with lastTickAt as an ISO string.
  const today = {
    agentAccountId: "9c44",
    triggerLoop: { ticks: 12, lastTickAt: "2026-12-01T11:59:55.000Z", lastError: null, openOrders: 1 },
    startedAt: "2026-12-01T10:00:00.000Z",
  };
  assert.deepEqual(parseLiveStatus(today), { lastTickAtMs: NOW - 5_000, startedAtMs: NOW - 2 * HOUR });
  assert.deepEqual(parseLiveStatus({ lastTickAt: NOW - 5_000, lastError: "  boom \n again " }), { lastTickAtMs: NOW - 5_000, lastError: "boom again" });
  assert.deepEqual(parseLiveStatus({ triggerLoop: { lastTickAt: String(NOW) } }), { lastTickAtMs: NOW });
  assert.deepEqual(parseLiveStatus({ triggerLoop: { lastTickAt: (NOW - 5_000) / 1000 } }), { lastTickAtMs: NOW - 5_000 }, "seconds are read as seconds");
  assert.deepEqual(parseLiveStatus({ triggerLoop: null, lastTickAt: "not a date" }), {});
  assert.equal(parseLiveStatus(null), undefined);
  assert.equal(parseLiveStatus("ok"), undefined);
  assert.equal(parseLiveStatus([1, 2]), undefined);
});

test("STALE_TICK_SECONDS defaults to 180 and refuses nonsense", () => {
  assert.equal(staleTickMs(undefined), 180_000);
  assert.equal(staleTickMs(""), 180_000);
  assert.equal(staleTickMs("300"), 300_000);
  assert.throws(() => staleTickMs("abc"), /STALE_TICK_SECONDS/);
  assert.throws(() => staleTickMs("0"), /STALE_TICK_SECONDS/);
});
