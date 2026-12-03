// Regression for F-09 of the external review of 2026-11-30: registration is renewed at half the
// attestation window, retried with backoff, and done again when the agent contract says the agent
// is not registered or no longer valid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash, type Hex } from "viem";

import { Executor } from "../src/executor.ts";
import type { TrackedOrder } from "../src/decide.ts";
import { Renewal } from "../src/registration.ts";
import { ANCHOR, ESCROW, OWNER, TOKEN } from "./fixtures.ts";

const DAY_MS = 24 * 3_600_000;
const WINDOW_MS = 7 * DAY_MS;

function harness(failures = 0) {
  const s = { clock: 0, registers: 0, failLeft: failures };
  const timers: Array<{ run: () => Promise<void>; ms: number; cancelled: boolean }> = [];
  const renewal = new Renewal({
    register: async () => {
      s.registers++;
      if (s.failLeft > 0) {
        s.failLeft--;
        throw new Error("HTTP 429 Too Many Requests");
      }
    },
    validUntil: async () => s.clock + WINDOW_MS,
    now: () => s.clock,
    schedule: (run, ms) => {
      const t = { run, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    log: () => {},
  });
  /** Moves the clock to the live timer and runs it. */
  const fire = async () => {
    const t = timers.filter((x) => !x.cancelled).at(-1)!;
    t.cancelled = true;
    s.clock += t.ms;
    await t.run();
  };
  const next = () => timers.filter((x) => !x.cancelled).at(-1)?.ms;
  return { s, renewal, fire, next };
}

test("F-09 fixed: renewal is scheduled at half the attestation window, again after every renewal", async () => {
  const h = harness();
  await h.renewal.start();
  assert.equal(h.next(), WINDOW_MS / 2);
  await h.fire();
  assert.equal(h.s.registers, 1);
  assert.equal(h.next(), WINDOW_MS / 2);
  assert.equal(h.renewal.status.validUntil, new Date(h.s.clock + WINDOW_MS).toISOString());
});

test("F-09 fixed: a failed renewal is retried with a growing wait, far inside the window", async () => {
  const h = harness(4);
  await h.renewal.start();
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    await h.fire();
    waits.push(h.next()!);
  }
  assert.deepEqual(waits, [60_000, 120_000, 240_000, 480_000]);
  assert.equal(h.renewal.status.failures, 4);
  await h.fire();
  assert.equal(h.s.registers, 5);
  assert.equal(h.renewal.status.failures, 0);
  assert.equal(h.next(), WINDOW_MS / 2);
});

test("F-09 fixed: an agent the contract no longer knows registers again at once, but not in a loop", async () => {
  const h = harness();
  await h.renewal.start();
  h.s.clock += DAY_MS;
  await h.renewal.renewNow();
  assert.equal(h.s.registers, 1);
  // A second error right after the new registration is from a send that started before it.
  await h.renewal.renewNow();
  assert.equal(h.s.registers, 1);
});

test("F-09 fixed: 'Agent not registered' and 'Invalid agent' pause sends and ask for a new registration", async () => {
  const leg = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 5n, slippageBps: 10, trailBps: 0 }, salt: zeroHash };
  const order = (id: bigint): TrackedOrder => ({ id, owner: OWNER, buy: false, token: TOKEN, amount: 1n, expiry: 10n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs: [leg] });
  for (const message of ["Smart contract panicked: Agent not registered", "Smart contract panicked: Invalid agent: [ExpiredAttestation]"]) {
    let clock = 0;
    let asked = 0;
    let fail = true;
    const executor = new Executor({
      client: { simulateContract: async () => ({}), estimateGas: async () => 1n, getTransactionCount: async () => 0, waitForTransactionReceipt: async () => ({ status: "success" }) } as never,
      from: OWNER,
      escrow: ESCROW,
      now: () => clock,
      sign: async () => {
        if (fail) throw new Error(message);
        return "0x01" as Hex;
      },
      broadcast: async () => `0x${"44".repeat(32)}` as Hex,
      onAgentInvalid: () => asked++,
    });
    const r = await executor.execute(order(1n), leg);
    assert.equal(r.status, "paused");
    assert.equal(asked, 1);
    assert.equal(executor.stats.failed, 0, "not an order failure");
    assert.deepEqual(await executor.execute(order(2n), leg), { status: "skipped", why: "paused" });
    fail = false;
    clock += 60_000;
    assert.equal((await executor.execute(order(1n), leg)).status, "executed", "no backoff for the order once registered");
  }
});
