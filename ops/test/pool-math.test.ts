import { test } from "node:test";
import assert from "node:assert/strict";

import { deviationBps, floorTick, isqrt, layout, liquidityForAmount0, liquidityForAmount1, poolPrice, sqrtPriceX96 } from "../src/pool-math.ts";

test("isqrt is exact around perfect squares", () => {
  for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 10n ** 40n, 10n ** 40n - 1n, 2n ** 200n + 12345n]) {
    const r = isqrt(n);
    assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n, `isqrt(${n})`);
  }
  assert.throws(() => isqrt(-1n));
});

test("isqrt finishes fast on sqrtPriceX96 sized inputs", () => {
  // This input once hung the deploy: the float estimate of its root was below the true root.
  const n = (10n ** 20n * 2n ** 192n) / 38_482_500_000n;
  const started = Date.now();
  const r = isqrt(n);
  assert.ok(r * r <= n && (r + 1n) * (r + 1n) > n);
  assert.equal(r, 4038759054931576808075573117832774n);
  assert.ok(Date.now() - started < 100);
  for (let i = 0n; i < 2000n; i++) {
    const m = n * 7919n + i * 10n ** 30n;
    const q = isqrt(m);
    assert.ok(q * q <= m && (q + 1n) * (q + 1n) > m);
  }
});

test("sqrtPriceX96 and poolPrice round trip within one unit in both orientations", () => {
  for (const price of [390_00000000n, 1n * 10n ** 8n, 12_345_67890123n]) {
    for (const token0 of [true, false]) {
      const back = poolPrice(sqrtPriceX96(price, token0), token0);
      const gap = back > price ? back - price : price - back;
      assert.ok(gap * 10_000_000n <= price, `price ${price} token0 ${token0} came back as ${back}`);
    }
  }
});

test("deviationBps rounds up like the escrow", () => {
  assert.equal(deviationBps(100n, 100n), 0n);
  assert.equal(deviationBps(103n, 100n), 300n);
  assert.equal(deviationBps(10_001n, 10_000n), 1n);
  assert.equal(deviationBps(100_001n, 100_000n), 1n);
});

test("floorTick rounds toward minus infinity", () => {
  assert.equal(floorTick(125, 60), 120);
  assert.equal(floorTick(-1, 60), -60);
  assert.equal(floorTick(-120, 60), -120);
  assert.equal(floorTick(0, 60), 0);
});

test("layout keeps both ranges off the current tick on the right sides", () => {
  for (const tick of [-276_000, -275_999, 276_013]) {
    for (const token0 of [true, false]) {
      const { usdg, stock } = layout(tick, 60, 2220, token0);
      // Token1-only ranges end at or below the tick, token0-only ranges start above it.
      const token1Range = token0 ? usdg : stock;
      const token0Range = token0 ? stock : usdg;
      assert.ok(token1Range.upper <= tick);
      assert.ok(token0Range.lower > tick);
      for (const r of [usdg, stock]) assert.equal((r.upper - r.lower) % 60, 0);
    }
  }
});

test("liquidity sizing is positive and linear in the amount", () => {
  const r = { lower: -276_000, upper: -273_780 };
  const l1 = liquidityForAmount1(1_000_000n * 10n ** 6n, r);
  assert.ok(l1 > 0n);
  const l1x2 = liquidityForAmount1(2_000_000n * 10n ** 6n, r);
  assert.ok(l1x2 > l1 * 199n / 100n && l1x2 < l1 * 201n / 100n);
  assert.ok(liquidityForAmount0(10n ** 18n, r) > 0n);
});
