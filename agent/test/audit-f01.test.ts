// Regression for F-01 of the external review of 2026-11-30 (was audits/poc/f01-dust-orders-starve-fills.test.ts).
// Same fakes and numbers as the proof of concept: the real TriggerLoop, OrderBook and Executor, a signer
// that follows consume_signature_budget in near-agent-contract/src/veilstop.rs (120 signatures per one
// hour window) and takes ten seconds per signature. The tests assert the fixed behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, zeroHash, type Hex } from "viem";
import { veilstopEscrowAbi, type OrderParams } from "@veilstop/shared";

import type { TrackedOrder } from "../src/decide.ts";
import { Executor } from "../src/executor.ts";
import { OrderBook } from "../src/orderbook.ts";
import { TriggerLoop } from "../src/loop.ts";
import { agentKey, v1Key, ANCHOR, CHAIN_ID, ESCROW, FakeReader, MemoryStore, OWNER, placeOrder, TOKEN, USD } from "./fixtures.ts";

const MAX_SIGNATURES_PER_HOUR = 120;
const HOUR_MS = 3_600_000;
const SIGN_MS = 10_000;
const POLL_MS = 5_000;

/** A take-profit at one hundred-millionth of a dollar: met by any feed price, so it fills at once. */
const DUST_LEG = { kind: 1 as const, triggerPrice: 1n, slippageBps: 0, trailBps: 0 };
/** 0.003 TSLA, about 1.17 USD at 390: above the default minimum, so only the ordering protects the stop. */
const PRICED_DUST = 3n * 10n ** 15n;
/** The victim: a stop-loss at 380 USD on 5 TSLA. */
const VICTIM_LEG = { kind: 0 as const, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 };

/** consume_signature_budget, line for line, plus the reset time get_signature_budget implies. */
class SignatureBudget {
  windowStart = 0;
  used = 0;
  consume(now: number): void {
    if (now - this.windowStart >= HOUR_MS) {
      this.windowStart = now;
      this.used = 0;
    }
    if (this.used >= MAX_SIGNATURES_PER_HOUR) throw new Error("Smart contract panicked: Signature budget for this hour is used up");
    this.used++;
  }
  resetAt(now: number): number {
    return now - this.windowStart >= HOUR_MS ? now : this.windowStart + HOUR_MS;
  }
}

async function world() {
  const reader = new FakeReader();
  const store = new MemoryStore();
  const state = { clock: 100 * HOUR_MS, filled: [] as bigint[], signs: 0, refused: 0, onFill: (_id: bigint) => {} };
  const book = new OrderBook({ reader, store, chainId: CHAIN_ID, escrow: ESCROW, orderKey: v1Key((await agentKey()).pair.privateKey), now: () => state.clock });
  const budget = new SignatureBudget();
  const executor = new Executor({
    client: {
      simulateContract: async () => ({}) as never,
      estimateGas: async () => 100_000n,
      getTransactionCount: async () => 0,
      waitForTransactionReceipt: async () => ({ status: "success" }) as never,
    } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => state.clock,
    sign: async (tx) => {
      state.signs++;
      try {
        budget.consume(state.clock);
      } catch (error) {
        state.refused++;
        throw error;
      }
      state.clock += SIGN_MS;
      // The calldata stands in for the serialized signed transaction.
      return tx.data;
    },
    broadcast: async (raw) => {
      const id = decodeFunctionData({ abi: veilstopEscrowAbi, data: raw }).args![0] as bigint;
      reader.orders[Number(id) - 1].status = 2;
      state.filled.push(id);
      state.onFill(id);
      return `0x${id.toString(16).padStart(64, "0")}` as Hex;
    },
    budgetResetAt: async () => budget.resetAt(state.clock),
  });
  const loop = new TriggerLoop({ book, reader, executor, tokens: [TOKEN], sessionOpen: () => true, nowSec: async () => 1n, nowMs: () => state.clock, minNotional: USD, log: () => {} });
  const dust = async (n: number, amount: bigint) => {
    for (let i = 0; i < n; i++) await placeOrder(reader, store, [DUST_LEG], { amount });
  };
  return { reader, store, budget, state, executor, loop, dust };
}

test("F-01a fixed: one-wei orders are below the minimum and the crossed stop fills on the next tick", async () => {
  const w = await world();
  await w.dust(MAX_SIGNATURES_PER_HOUR, 1n);
  const victim = await placeOrder(w.reader, w.store, [VICTIM_LEG], { amount: 5n * 10n ** 18n });

  const waits = await w.loop.tick();
  assert.equal(w.state.signs, 0, "no signature goes to a one-wei order");
  assert.deepEqual(Object.fromEntries(waits), { "below-minimum": MAX_SIGNATURES_PER_HOUR, "not-triggered": 1 });

  w.reader.push(379_00000000n, 2_000n);
  const crossedAt = w.state.clock;
  w.state.clock += POLL_MS;
  await w.loop.tick();
  assert.deepEqual(w.state.filled, [victim.id]);
  assert.ok(w.state.clock - crossedAt <= POLL_MS + SIGN_MS, `filled ${(w.state.clock - crossedAt) / 1000} s after the cross`);
  assert.equal(w.budget.used, 1);
});

test("F-01a fixed: dust above the minimum cannot hold back a stop that crosses while the queue is filled", async () => {
  const w = await world();
  await w.dust(MAX_SIGNATURES_PER_HOUR, PRICED_DUST);
  const victim = await placeOrder(w.reader, w.store, [VICTIM_LEG], { amount: 5n * 10n ** 18n });

  // The price falls through the victim's stop while the agent is busy with the fifth dust fill.
  let crossedAt = 0;
  let fillAt = 0;
  w.state.onFill = (id) => {
    if (w.state.filled.length === 5) {
      w.reader.push(379_00000000n, 2_000n);
      crossedAt = w.state.clock;
    }
    if (id === victim.id) fillAt = w.state.clock;
  };

  await w.loop.tick();
  // The market is read again before every attempt, so the stop is the very next fill.
  assert.equal(w.state.filled[5], victim.id);
  assert.ok(fillAt - crossedAt <= SIGN_MS, `filled ${(fillAt - crossedAt) / 1000} s after the cross`);
  // The rest of the window goes to dust, then the budget error pauses every send instead of failing an order.
  assert.equal(w.state.filled.length, MAX_SIGNATURES_PER_HOUR);
  assert.equal(w.state.refused, 1);
  assert.equal(w.executor.stats.failed, 0, "a used up budget is not an order failure");
  assert.equal(w.loop.status.sendsPausedUntil, new Date(w.budget.windowStart + HOUR_MS).toISOString());

  // No send is tried while the window is used up.
  const signs = w.state.signs;
  while (w.state.clock + POLL_MS < w.budget.windowStart + HOUR_MS) {
    w.state.clock += POLL_MS;
    await w.loop.tick();
  }
  assert.equal(w.state.signs, signs, "nothing is signed during the pause");
  w.state.clock += POLL_MS;
  await w.loop.tick();
  assert.equal(w.state.filled.length, MAX_SIGNATURES_PER_HOUR + 1, "the last dust order fills after the reset");
  assert.equal(w.loop.status.sendsPausedUntil, null);
});

test("F-01b fixed: 120 fresh dust orders at every window reset never keep the crossed stop from filling", async () => {
  const w = await world();
  await w.dust(MAX_SIGNATURES_PER_HOUR, PRICED_DUST);
  const victim = await placeOrder(w.reader, w.store, [VICTIM_LEG], { amount: 5n * 10n ** 18n });
  // The stop is already crossed when the first batch lands.
  w.reader.push(379_00000000n, 1_100n);

  let batches = 1;
  const HOURS = 6;
  const t0 = w.state.clock;
  while (w.state.clock < t0 + HOURS * HOUR_MS) {
    // get_signature_budget is a public view, so the attacker sees the reset and re-arms right then.
    if (w.state.clock - w.budget.windowStart >= HOUR_MS && w.budget.windowStart !== 0) {
      w.reader.now += 3_600n;
      await w.dust(MAX_SIGNATURES_PER_HOUR, PRICED_DUST);
      batches++;
    }
    await w.loop.tick();
    w.state.clock += POLL_MS;
  }

  assert.equal(w.state.filled[0], victim.id, "the crossed stop is the first fill");
  assert.equal(w.reader.orders[Number(victim.id) - 1].status, 2);
  assert.equal(w.executor.stats.failed, 0);
  assert.ok(w.state.refused <= batches + 1, `${w.state.refused} refused signatures in ${batches} windows`);
});

test("F-01: without the budget view the pause runs to an hour after the window's first signature", async () => {
  const leg = { commitment: zeroHash, params: VICTIM_LEG, salt: zeroHash };
  const order = (id: bigint): TrackedOrder => ({ id, owner: OWNER, buy: false, token: TOKEN, amount: 1n, expiry: 10n, createdAt: 1n, ...ANCHOR, commitmentA: zeroHash, commitmentB: zeroHash, legs: [leg] });
  const budget = new SignatureBudget();
  let clock = 50 * HOUR_MS;
  const executor = new Executor({
    client: { simulateContract: async () => ({}), estimateGas: async () => 1n, getTransactionCount: async () => 0, waitForTransactionReceipt: async () => ({ status: "success" }) } as never,
    from: OWNER,
    escrow: ESCROW,
    now: () => clock,
    sign: async () => {
      budget.consume(clock);
      clock += SIGN_MS;
      return "0x01" as Hex;
    },
    broadcast: async () => `0x${"55".repeat(32)}` as Hex,
    budgetResetAt: async () => {
      throw new Error("fetch failed");
    },
  });
  for (let i = 1; i <= MAX_SIGNATURES_PER_HOUR; i++) assert.equal((await executor.execute(order(BigInt(i)), leg)).status, "executed");
  const r = await executor.execute(order(999n), leg);
  assert.equal(r.status, "paused");
  // The agent knows when its first signature came back, at most one signature after the window opened.
  const until = r.status === "paused" ? r.until : 0;
  assert.ok(until >= budget.windowStart + HOUR_MS && until <= budget.windowStart + HOUR_MS + SIGN_MS, `paused until ${until - budget.windowStart} ms after the window opened`);
  assert.equal(executor.stats.failed, 0);
});

test("F-01: triggered orders fill by value, and orders already met at creation go last", async () => {
  const w = await world();
  const stop = (triggerPrice: bigint): OrderParams => ({ kind: 0, triggerPrice, slippageBps: 100, trailBps: 0 });
  const small = await placeOrder(w.reader, w.store, [stop(385_00000000n)], { amount: 10n ** 16n }); // 0.01 TSLA, about 3.79 USD
  const large = await placeOrder(w.reader, w.store, [stop(385_00000000n)], { amount: 10n ** 18n }); // 1 TSLA, about 379 USD
  const buy = await placeOrder(w.reader, w.store, [{ kind: 3, triggerPrice: 385_00000000n, slippageBps: 100, trailBps: 0 }], { buy: true, amount: 100n * USD });
  const market = await placeOrder(w.reader, w.store, [DUST_LEG], { amount: 5n * 10n ** 18n }); // about 1,895 USD, met at creation
  const trailing = await placeOrder(w.reader, w.store, [{ kind: 2, triggerPrice: 0n, slippageBps: 100, trailBps: 100 }], { amount: 2n * 10n ** 18n });
  // Every order was created at 1000 with the feed at 390 (round 1), then the price falls to 379.
  w.reader.push(379_00000000n, 1_100n);

  await w.loop.tick();
  assert.deepEqual(w.state.filled, [trailing.id, large.id, buy.id, small.id, market.id]);
});
