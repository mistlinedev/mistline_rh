import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Address, Hex } from "viem";

import {
  COMMITMENT_TAG,
  computeCommitment,
  isBuyKind,
  kindFitsSide,
  minOutFor,
  minOutForBuy,
  randomSalt,
  trailMet,
  trailTriggerPrice,
  triggerMet,
  type CommitmentContext,
  type OrderParams,
} from "../src/order.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/commitment-vectors.json", import.meta.url), "utf8"));

const ctx: CommitmentContext = {
  chainId: 46630,
  escrow: "0x00000000000000000000000000000000000e5c40",
  owner: "0x1111111111111111111111111111111111111111",
  token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
  amount: 10n ** 18n,
  expiry: 1_800_000_000n,
};
const stop: OrderParams = { kind: 0, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };
const salt: Hex = "0x0101010101010101010101010101010101010101010101010101010101010101";

test("commitment tag matches the Solidity constant", () => {
  assert.equal(COMMITMENT_TAG, fixture.tag);
});

test("commitments match the shared vectors that the Foundry test checks against Solidity", () => {
  assert.equal(fixture.vectors.length, 6);
  for (const v of fixture.vectors) {
    const got = computeCommitment(
      {
        chainId: BigInt(v.chainId),
        escrow: v.escrow as Address,
        owner: v.owner as Address,
        token: v.token as Address,
        amount: BigInt(v.amount),
        expiry: BigInt(v.expiry),
      },
      { kind: Number(v.kind) as OrderParams["kind"], triggerPrice: BigInt(v.triggerPrice), slippageBps: Number(v.slippageBps), trailBps: Number(v.trailBps) },
      v.salt as Hex,
    );
    assert.equal(got, v.commitment);
  }
});

test("every bound field changes the commitment", () => {
  const base = computeCommitment(ctx, stop, salt);
  const variants: [CommitmentContext, OrderParams, Hex][] = [
    [{ ...ctx, chainId: 4663 }, stop, salt],
    [{ ...ctx, escrow: "0x00000000000000000000000000000000000e5c41" }, stop, salt],
    [{ ...ctx, owner: "0x2222222222222222222222222222222222222222" }, stop, salt],
    [{ ...ctx, token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC" }, stop, salt],
    [{ ...ctx, amount: ctx.amount + 1n }, stop, salt],
    [{ ...ctx, expiry: ctx.expiry + 1n }, stop, salt],
    [ctx, { ...stop, kind: 1 }, salt],
    [ctx, { ...stop, triggerPrice: stop.triggerPrice + 1n }, salt],
    [ctx, { ...stop, slippageBps: 101 }, salt],
    [ctx, stop, "0x0101010101010101010101010101010101010101010101010101010101010102"],
  ];
  for (const [c, p, s] of variants) assert.notEqual(computeCommitment(c, p, s), base);
  const trail: OrderParams = { kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 };
  assert.notEqual(computeCommitment(ctx, trail, salt), computeCommitment(ctx, { ...trail, trailBps: 501 }, salt));
});

test("trailing stop params are validated by kind", () => {
  const trail: OrderParams = { kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 };
  assert.doesNotThrow(() => computeCommitment(ctx, trail, salt));
  assert.throws(() => computeCommitment(ctx, { ...trail, trailBps: 0 }, salt), /trailBps/);
  assert.throws(() => computeCommitment(ctx, { ...trail, trailBps: 10_000 }, salt), /trailBps/);
  assert.throws(() => computeCommitment(ctx, { ...trail, trailBps: 2.5 }, salt), /trailBps/);
  assert.throws(() => computeCommitment(ctx, { ...trail, triggerPrice: 1n }, salt), /triggerPrice/);
  assert.throws(() => computeCommitment(ctx, { ...stop, trailBps: 1 }, salt), /trailBps/);
});

test("trailMet matches the Solidity check and its inclusive boundary", () => {
  // Same numbers as test_Trailing_FiresAfterRiseAndFall: 5 percent below 420 is 399.
  assert.equal(trailMet(500, 399_00000000n, 420_00000000n), true);
  assert.equal(trailMet(500, 399_00000001n, 420_00000000n), false);
  assert.equal(trailTriggerPrice(500, 420_00000000n), 399_00000000n);
  const trail: OrderParams = { kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 500 };
  assert.equal(triggerMet(trail, 1n), false);
});

test("invalid inputs are rejected before hashing", () => {
  assert.throws(() => computeCommitment(ctx, { ...stop, kind: 5 as 0 }, salt), /kind/);
  assert.throws(() => computeCommitment(ctx, { ...stop, triggerPrice: 0n }, salt), /triggerPrice/);
  assert.throws(() => computeCommitment(ctx, { ...stop, slippageBps: 10_000 }, salt), /slippageBps/);
  assert.throws(() => computeCommitment(ctx, { ...stop, slippageBps: 1.5 }, salt), /slippageBps/);
  assert.throws(() => computeCommitment(ctx, stop, "0x01"), /salt/);
  assert.throws(() => computeCommitment({ ...ctx, expiry: 2n ** 64n }, stop, salt), /expiry/);
  assert.throws(() => computeCommitment({ ...ctx, owner: "0x123" as Address }, stop, salt), /owner/);
});

test("randomSalt returns 32 distinct random bytes", () => {
  const a = randomSalt();
  const b = randomSalt();
  assert.match(a, /^0x[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test("minOutFor matches the Solidity value", () => {
  // Same case as test_MinOutFor_ConcreteValue: 1 TSLA at 388.00 with 100 bps is 384.12 USDG.
  assert.equal(minOutFor(10n ** 18n, 388_00000000n, 100), 384_120_000n);
});

test("minOutForBuy matches the Solidity value", () => {
  // Same case as test_MinOutForBuy_ConcreteValue: 388 USDG at 388.00 with 100 bps is 0.99 TSLA.
  assert.equal(minOutForBuy(388_000_000n, 388_00000000n, 100), 99n * 10n ** 16n);
  assert.equal(minOutForBuy(1n, 3_00000000n, 0), 333_333_333_333n);
});

test("buy kinds fire like the escrow and only fit buy orders", () => {
  const dip: OrderParams = { kind: 3, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };
  const breakout: OrderParams = { kind: 4, triggerPrice: 400_00000000n, slippageBps: 100, trailBps: 0 };
  assert.equal(triggerMet(dip, 380_00000000n), true);
  assert.equal(triggerMet(dip, 380_00000001n), false);
  assert.equal(triggerMet(breakout, 400_00000000n), true);
  assert.equal(triggerMet(breakout, 399_99999999n), false);
  assert.equal(isBuyKind(3), true);
  assert.equal(isBuyKind(2), false);
  assert.equal(kindFitsSide(3, true), true);
  assert.equal(kindFitsSide(3, false), false);
  assert.equal(kindFitsSide(0, true), false);
  assert.equal(kindFitsSide(2, false), true);
  assert.doesNotThrow(() => computeCommitment(ctx, dip, salt));
  assert.throws(() => computeCommitment(ctx, { ...dip, trailBps: 5 }, salt), /trailBps/);
});

test("triggerMet uses inclusive boundaries", () => {
  assert.equal(triggerMet(stop, 380_00000000n), true);
  assert.equal(triggerMet(stop, 380_00000001n), false);
  const tp: OrderParams = { kind: 1, triggerPrice: 400_00000000n, slippageBps: 100, trailBps: 0 };
  assert.equal(triggerMet(tp, 400_00000000n), true);
  assert.equal(triggerMet(tp, 399_99999999n), false);
});
