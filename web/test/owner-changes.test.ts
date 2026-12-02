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
