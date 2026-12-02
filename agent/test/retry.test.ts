import { test } from "node:test";
import assert from "node:assert/strict";

import { withRetry } from "../src/retry.ts";

test("withRetry retries failed steps with a capped, doubling delay", async () => {
  let calls = 0;
  const messages: string[] = [];
  const result = await withRetry(
    "Step",
    async () => {
      calls++;
      if (calls < 4) throw new Error(`rate limited ${calls}`);
      return "done";
    },
    { initialMs: 1_000, maxMs: 3_000, log: (message) => messages.push(message) },
  ).catch((error) => error);
  assert.equal(result, "done");
  assert.equal(calls, 4);
  assert.deepEqual(messages, [
    "Step failed, retrying in 1 s:",
    "Step failed, retrying in 2 s:",
    "Step failed, retrying in 3 s:",
  ]);
});

test("withRetry returns at once when the step succeeds", async () => {
  const messages: string[] = [];
  assert.equal(await withRetry("Step", async () => 42, { log: (message) => messages.push(message) }), 42);
  assert.deepEqual(messages, []);
});
