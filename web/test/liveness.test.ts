// F-05 regression (was audits/poc/f05-agent-online-is-not-liveness.test.ts, which passed on the weak
// rule `valid_until_ms > now`). The app now also needs validity "Valid". A dead CVM with a Valid entry
// is caught through the agent's own last tick, read by the /api/agent-status relay
// (test/agent-status.test.ts), and by the VPS watch (ops/test/agent-watch.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

import { agentOnline, orderStatus, STATUS_OPEN, type AgentListing } from "../src/lib/status.ts";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const DAY = 86_400_000;
const gates = { enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true };
const expiry = BigInt(Math.floor((NOW + 30 * DAY) / 1000));
const chainNow = BigInt(Math.floor(NOW / 1000));

test("F-05: an entry the contract marks Invalid is not online, even with time left on its attestation", () => {
  // After an image change the approve step removes the old measurement set. The old agent can no
  // longer sign, yet its entry stays listed until someone removes it.
  const listed: AgentListing[] = [{ valid_until_ms: String(NOW + 5 * DAY), validity: { Invalid: ["InvalidMeasurements"] } }];
  assert.equal(agentOnline(listed, NOW), false);
  const view = orderStatus(STATUS_OPEN, expiry, chainNow, gates, agentOnline(listed, NOW));
  assert.equal(view.detail, "The agent is offline, so the order waits in escrow");
});

test("online needs validity Valid and an attestation that has not run out", () => {
  assert.equal(agentOnline([{ valid_until_ms: String(NOW + DAY), validity: "Valid" }], NOW), true);
  assert.equal(agentOnline([{ valid_until_ms: NOW + DAY, validity: "Valid" }], NOW), true, "a number works too");
  assert.equal(agentOnline([{ valid_until_ms: String(NOW - 1), validity: "Valid" }], NOW), false, "expired");
  assert.equal(agentOnline([{ valid_until_ms: String(NOW + DAY) }], NOW), false, "no validity field");
  assert.equal(agentOnline([{ valid_until_ms: String(NOW + DAY), validity: "valid" }], NOW), false, "only the exact variant");
  assert.equal(agentOnline([], NOW), false);
  assert.equal(agentOnline(undefined, NOW), undefined, "not loaded yet");
  const mixed: AgentListing[] = [
    { valid_until_ms: String(NOW + 5 * DAY), validity: { Invalid: ["ExpiredAttestation"] } },
    { valid_until_ms: String(NOW + DAY), validity: "Valid" },
  ];
  assert.equal(agentOnline(mixed, NOW), true, "one Valid entry is enough");
  assert.equal(orderStatus(STATUS_OPEN, expiry, chainNow, gates, agentOnline(mixed, NOW)).detail, "Watching the trigger");
  assert.equal(orderStatus(STATUS_OPEN, expiry, chainNow, gates, agentOnline(undefined, NOW)).detail, "In escrow, checking the agent");
});

test("the live get_agents shape parses as Valid", () => {
  // One entry as veilstop-agent-tee-fe2d65.testnet returned it on 2026-11-30, measurements left out.
  const live = JSON.parse('[{"account_id":"9c4417a3","ppid":"3e306e133b7fdaa7bb79f67634cb520c","valid_until_ms":"1796609753288","validity":"Valid"}]') as AgentListing[];
  assert.equal(agentOnline(live, Date.parse("2026-12-01T00:00:00Z")), true);
  assert.equal(agentOnline(live, 1796609753288), false, "not past valid_until_ms");
});
