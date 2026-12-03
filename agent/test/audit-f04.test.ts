// Regression for F-04 of the external review of 2026-11-30 (was audits/poc/f04-backoff-skips-fillable-stop.test.ts).
// A failed simulation costs no signature, so it only waits a flat few seconds and does not raise the
// failure count. Failures that spent a signature or a send still back off exponentially.
import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash, type Hex } from "viem";

import { Executor } from "../src/executor.ts";
import type { TrackedOrder } from "../src/decide.ts";
import { ANCHOR, ESCROW, fakeSigner, OWNER, TOKEN } from "./fixtures.ts";

const POLL_MS = 5_000;
const HOUR_MS = 3_600_000;
const leg = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 }, salt: `0x${"ab".repeat(32)}` as Hex };
const order: TrackedOrder = { id: 7n, owner: OWNER, buy: false, token: TOKEN, amount: 5n * 10n ** 18n, expiry: 2_000_000_000n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs: [leg] };

function harness() {
  const s = { clock: 0, poolThin: true, simulations: 0, sent: 0, receipt: "success" as "success" | "reverted" };
  const executor = new Executor({
    client: {
      simulateContract: async () => {
        s.simulations++;
        // The escrow's SlippageExceeded: the pool is inside the band but too thin for this order right now.
        if (s.poolThin) throw new Error("SlippageExceeded");
        return {} as never;
      },
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: s.receipt }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => s.clock,
    ...fakeSigner(async () => {
      s.sent++;
      return `0x${"22".repeat(32)}` as Hex;
    }),
  });
  /** Calls execute every poll, as the trigger loop does while the stop is crossed, until `until` returns true. */
  const poll = async (until: () => boolean) => {
    while (!until()) {
      await executor.execute(order, leg);
      if (!until()) s.clock += POLL_MS;
    }
  };
  return { s, executor, poll };
}

test("F-04a fixed: a fillable stop is simulated again within one poll after a thin pool recovers", async () => {
  // Five failed simulations (pool thin for under four minutes worth of polls) and seven, then forty-five.
  for (const failures of [5, 7, 45]) {
    const { s, executor, poll } = harness();
    await poll(() => s.simulations === failures);
    assert.equal(s.sent, 0);

    // Arbitrage refills the pool five seconds later. The escrow would now fill the order.
    s.clock += POLL_MS;
    s.poolThin = false;
    const recoveredAt = s.clock;
    await poll(() => s.sent === 1);

    const dead = s.clock - recoveredAt;
    assert.ok(dead <= POLL_MS, `dead time ${dead} ms after ${failures} failed simulations`);
    // One simulation before the signature and one before the broadcast.
    assert.equal(s.simulations, failures + 2);
    assert.equal(executor.stats.executed, 1);
  }
});

test("F-04b fixed: earlier failed simulations do not lock the order out when it crosses again", async () => {
  const { s, executor, poll } = harness();
  await poll(() => s.simulations === 7);

  // The price recovers above the stop. The loop stops calling execute for this order for a day.
  s.clock += 24 * HOUR_MS;

  // Next day the stop is crossed again and the first simulation fails once.
  const r = await executor.execute(order, leg);
  assert.equal(r.status, "failed");
  const failedAt = s.clock;
  s.poolThin = false;
  await poll(() => s.sent === 1);
  assert.ok(s.clock - failedAt <= POLL_MS, `lockout ${s.clock - failedAt} ms`);
});

test("F-04: a failed simulation does not raise the failure count that spent failures back off on", async () => {
  const { s, executor, poll } = harness();
  await poll(() => s.simulations === 20);
  s.poolThin = false;
  s.receipt = "reverted";
  s.clock += POLL_MS;
  assert.equal((await executor.execute(order, leg)).status, "failed");
  // First spent failure: the base 15 s wait, not 15 s doubled twenty times.
  s.clock += 14_999;
  assert.deepEqual(await executor.execute(order, leg), { status: "skipped", why: "backoff" });
  s.clock += 1;
  s.receipt = "success";
  assert.equal((await executor.execute(order, leg)).status, "executed");
});

test("F-04: failures that spent a signature still back off exponentially, and a quiet hour clears the count", async () => {
  const { s, executor } = harness();
  s.poolThin = false;
  s.receipt = "reverted";
  assert.equal((await executor.execute(order, leg)).status, "failed");
  const waits: number[] = [];
  for (let i = 0; i < 3; i++) {
    const failedAt = s.clock;
    while ((await executor.execute(order, leg)).status === "skipped") s.clock += 1_000;
    waits.push(s.clock - failedAt);
  }
  // Every attempt after a wait reverted again. Waits of 15, 30 and 60 seconds.
  assert.deepEqual(waits, [15_000, 30_000, 60_000]);
  assert.equal(s.sent, 4);

  // An hour without a spent failure: the next passing simulation clears the count.
  s.clock += HOUR_MS;
  assert.equal((await executor.execute(order, leg)).status, "failed");
  s.clock += 15_000;
  assert.notEqual((await executor.execute(order, leg)).status, "skipped", "back to the 15 s base wait");
});
