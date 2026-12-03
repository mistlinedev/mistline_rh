import { test } from "node:test";
import assert from "node:assert/strict";

import { changeState, formatDelay } from "../src/lib/owner-changes.ts";

const WEEK = 7n * 86_400n;

test("a queued change waits until readyAt, is ready through the grace period and lapses after it", () => {
  assert.equal(changeState(1_000n, 999n, WEEK), "waiting");
  assert.equal(changeState(1_000n, 1_000n, WEEK), "ready");
  assert.equal(changeState(1_000n, 1_000n + WEEK, WEEK), "ready", "the last second still applies, like _checkReady");
  assert.equal(changeState(1_000n, 1_001n + WEEK, WEEK), "lapsed");
});

test("the change delay reads in its largest whole unit", () => {
  assert.equal(formatDelay(0n), "none");
  assert.equal(formatDelay(1n), "1 second");
  assert.equal(formatDelay(600n), "10 minutes");
  assert.equal(formatDelay(3_600n), "1 hour");
  assert.equal(formatDelay(48n * 3_600n), "48 hours");
  assert.equal(formatDelay(30n * 86_400n), "30 days");
  assert.equal(formatDelay(90n), "90 seconds");
});

test("changedFields lists what a queued market change would alter, addresses compared without case", async () => {
  const { changedFields, changeIsLive } = await import("../src/lib/owner-changes.ts");
  const now = {
    feed: "0x50d0418cf2863d393cc50cf144d0cd4e28082bdf",
    pool: "0x99167E95c3F7338182CDB5ea629fAbcF7456bc01",
    maxStaleness: 21_600,
    maxDeviationBps: 500,
    maxSlippageBps: 500,
    checkOraclePaused: true,
  } as const;
  assert.deepEqual(changedFields(now, { ...now, feed: "0x50D0418CF2863D393CC50CF144D0CD4E28082BDF" }), [], "same feed in another case");
  assert.deepEqual(changedFields(now, { ...now, checkOraclePaused: false }), ["checkOraclePaused"], "the pause check alone is a change");
  assert.deepEqual(changedFields(now, { ...now, pool: "0x0000000000000000000000000000000000000001", maxSlippageBps: 300 }), ["pool", "maxSlippageBps"]);
  assert.equal(changeIsLive(1_000n, 999n, WEEK), true);
  assert.equal(changeIsLive(1_000n, 1_000n + WEEK, WEEK), true);
  assert.equal(changeIsLive(1_000n, 1_001n + WEEK, WEEK), false);
});
