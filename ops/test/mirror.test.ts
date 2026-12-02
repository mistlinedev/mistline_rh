import { test } from "node:test";
import assert from "node:assert/strict";

import { gapBps, planMirror, type MirrorInput } from "../src/mirror.ts";

const base: MirrorInput = {
  mainnet: { answer: 380_00000000n, updatedAt: 1_000_000n },
  testnet: { answer: 375_00000000n, updatedAt: 999_000n },
  now: 1_000_300n,
  maxStaleness: 21_600n,
  poolPrice: 375_00000000n,
  realignBps: 100n,
};

test("a new fresh mainnet round is pushed and the pool follows a gap above the threshold", () => {
  const p = planMirror(base);
  assert.equal(p.pushFeed, true);
  assert.equal(p.target, 380_00000000n);
  assert.equal(p.movePool, true);
  assert.equal(p.reason, "new mainnet round");
});

test("a heartbeat round with the same answer is pushed to keep testnet fresh", () => {
  const p = planMirror({ ...base, testnet: { answer: 380_00000000n, updatedAt: 999_000n }, poolPrice: 380_00000000n });
  assert.equal(p.pushFeed, true);
  assert.equal(p.movePool, false);
});

test("nothing is pushed when testnet already mirrors the latest round", () => {
  const p = planMirror({ ...base, testnet: { answer: 380_00000000n, updatedAt: 1_000_100n }, poolPrice: 380_00000000n });
  assert.equal(p.pushFeed, false);
  assert.equal(p.reason, "testnet already mirrors the latest mainnet round");
});

test("a round that landed between the read and the push is still caught by its answer", () => {
  // Testnet was pushed at 1_000_100 with the old answer, mainnet reported at 1_000_050.
  const p = planMirror({ ...base, mainnet: { answer: 381_00000000n, updatedAt: 1_000_050n }, testnet: { answer: 380_00000000n, updatedAt: 1_000_100n } });
  assert.equal(p.pushFeed, true);
  assert.equal(p.reason, "mainnet answer differs");
});

test("a stale mainnet round is never pushed, so testnet goes stale with it", () => {
  const p = planMirror({ ...base, now: base.mainnet.updatedAt + 21_601n });
  assert.equal(p.pushFeed, false);
  assert.equal(p.target, 375_00000000n);
  assert.equal(p.reason, "mainnet stale, testnet left to go stale too");
});

test("the pool is realigned to the testnet price when a fill moved it, even without a push", () => {
  const p = planMirror({ ...base, now: base.mainnet.updatedAt + 30_000n, poolPrice: 360_00000000n });
  assert.equal(p.pushFeed, false);
  assert.equal(p.movePool, true);
  assert.equal(p.gapBps, 400n);
});

test("a gap at the threshold leaves the pool alone", () => {
  const p = planMirror({ ...base, testnet: { answer: 380_00000000n, updatedAt: 1_000_100n }, poolPrice: 383_80000000n });
  assert.equal(p.gapBps, 100n);
  assert.equal(p.movePool, false);
});

test("gapBps rounds up and rejects a zero feed", () => {
  assert.equal(gapBps(100_01n, 100_00n), 1n);
  assert.equal(gapBps(100_00n, 100_00n), 0n);
  assert.throws(() => gapBps(1n, 0n));
});

test("the mirror reads the same mainnet feed as the shared addresses", async () => {
  const { mainnetAddresses } = await import("@veilstop/shared");
  const { MAINNET_TSLA_FEED } = await import("../src/mirror.ts");
  assert.equal(MAINNET_TSLA_FEED, mainnetAddresses.markets.TSLA.feed);
});
