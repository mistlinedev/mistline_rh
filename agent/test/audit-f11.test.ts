// Regression for F-11 of the external review of 2026-11-30: /status is cached, so a request flood
// cannot make the agent call NEAR or the Robinhood RPC once per request.
import { test } from "node:test";
import assert from "node:assert/strict";

import { cachedAsync, STATUS_CACHE_MS } from "../src/cache.ts";

test("F-11 fixed: a flood of status requests makes one upstream read per 15 seconds", async () => {
  let clock = 0;
  let upstream = 0;
  const status = cachedAsync(
    async () => {
      upstream++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { read: upstream };
    },
    STATUS_CACHE_MS,
    () => clock,
  );
  assert.equal(STATUS_CACHE_MS, 15_000);

  const flood = await Promise.all(Array.from({ length: 200 }, () => status()));
  assert.equal(upstream, 1, "concurrent requests share one read");
  assert.ok(flood.every((r) => r.read === 1));

  clock += 14_999;
  for (let i = 0; i < 100; i++) await status();
  assert.equal(upstream, 1);

  clock += 1;
  assert.deepEqual(await status(), { read: 2 });
  assert.equal(upstream, 2);
});

test("F-11 fixed: a failed read is not cached, and the next request tries again", async () => {
  let calls = 0;
  const status = cachedAsync(async () => {
    calls++;
    if (calls === 1) throw new Error("upstream down");
    return calls;
  }, STATUS_CACHE_MS);
  await assert.rejects(status(), /upstream down/);
  assert.equal(await status(), 2);
  assert.equal(await status(), 2);
});
