import { test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash } from "viem";

import { decide, type LegSecret, type MarketView, type TrackedOrder } from "../src/decide.ts";
import { ANCHOR, OWNER, TOKEN } from "./fixtures.ts";

const market: MarketView = { enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true, feedPrice: 380_00000000n };
const stop = { commitment: zeroHash, params: { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 }, salt: zeroHash };
const tp = { commitment: zeroHash, params: { kind: 1 as const, triggerPrice: 420_00000000n, slippageBps: 100, trailBps: 0 }, salt: zeroHash };
const order = (legs: LegSecret[] = [stop, tp]): TrackedOrder => ({ id: 1n, owner: OWNER, buy: false, token: TOKEN, amount: 1n, expiry: 1000n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs });

test("executes a crossed stop at the inclusive boundary", () => {
  const d = decide(order(), market, 999n, true);
  assert.equal(d.action, "execute");
  assert.equal(d.action === "execute" && d.leg, stop);
});

test("a buy limit fires at or below its trigger and a buy stop at or above", () => {
  const dip = { commitment: zeroHash, params: { kind: 3 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 }, salt: zeroHash };
  const breakout = { commitment: zeroHash, params: { kind: 4 as const, triggerPrice: 420_00000000n, slippageBps: 100, trailBps: 0 }, salt: zeroHash };
  const buy = (leg: LegSecret): TrackedOrder => ({ ...order([leg]), buy: true });
  assert.equal(decide(buy(dip), market, 1n, true).action, "execute");
  assert.deepEqual(decide(buy(dip), { ...market, feedPrice: 380_00000001n }, 1n, true), { action: "wait", reason: "not-triggered" });
  assert.equal(decide(buy(breakout), { ...market, feedPrice: 420_00000000n }, 1n, true).action, "execute");
  assert.deepEqual(decide(buy(breakout), { ...market, feedPrice: 419_99999999n }, 1n, true), { action: "wait", reason: "not-triggered" });
});

test("picks the take-profit leg of a bracket when the price is above it", () => {
  const d = decide(order(), { ...market, feedPrice: 420_00000000n }, 1n, true);
  assert.equal(d.action === "execute" && d.leg, tp);
});

test("waits with the reason the escrow would revert with", () => {
  const cases: Array<[Partial<MarketView> | undefined, string, bigint?, boolean?, TrackedOrder?]> = [
    [{}, "expired", 1001n],
    [{}, "no-keys", 1n, true, order([])],
    [undefined, "no-market"],
    [{ enabled: false }, "market-disabled"],
    [{ feedOk: false }, "feed-bad"],
    [{ fresh: false }, "stale"],
    [{ oraclePaused: true }, "oracle-paused"],
    [{ feedPrice: 400_00000000n }, "not-triggered"],
    [{}, "session-closed", 1n, false],
    [{ withinBand: false }, "out-of-band"],
  ];
  for (const [patch, reason, now = 1n, session = true, o = order()] of cases) {
    const d = decide(o, patch === undefined ? undefined : { ...market, ...patch }, now, session);
    assert.deepEqual(d, { action: "wait", reason }, reason);
  }
});
