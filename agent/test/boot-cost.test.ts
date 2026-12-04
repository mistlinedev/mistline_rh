// The sponsor used to send 1.5 NEAR to every new agent account, of which a boot spent about 0.03 and
// the rest was lost when the CVM died (the account key lives only in the TEE). Now the account is
// kept between a floor and a small target, and a clean shutdown sweeps it back to the sponsor.
import { test } from "node:test";
import assert from "node:assert/strict";

import { registerOnce } from "../src/agent.ts";
import { CALL_RESERVATION_NEAR, DEFAULT_FLOOR_NEAR, DEFAULT_TARGET_NEAR, Funding, fundingLevels, topUpAmount } from "../src/funding.ts";
import { Renewal } from "../src/registration.ts";
import { TriggerLoop } from "../src/loop.ts";
import { stopThenDelete, sweep, withDeadline } from "../src/sweep.ts";

function fakeAccount(start: number) {
  const s = { balance: start, funded: [] as number[], reads: 0 };
  const funding = new Funding({
    balance: async () => {
      s.reads++;
      return s.balance;
    },
    fund: async (near) => {
      s.funded.push(near);
      s.balance += near;
    },
    log: () => {},
  });
  return { s, funding };
}

test("a new agent account gets the small target, not 1.5 NEAR", async () => {
  const { s, funding } = fakeAccount(0);
  await funding.ensure();
  assert.deepEqual(s.funded, [DEFAULT_TARGET_NEAR]);
  assert.ok(DEFAULT_TARGET_NEAR <= 0.5, "the most a crash can strand");
  assert.equal(funding.status.topUps, 1);
  assert.equal(funding.status.fundedNear, DEFAULT_TARGET_NEAR);
});

test("the floor and target cover one 300 TGas reservation, so a call never fails before a top-up", () => {
  assert.ok(DEFAULT_FLOOR_NEAR > CALL_RESERVATION_NEAR, "below the floor a top-up runs before the next call");
  assert.ok(DEFAULT_TARGET_NEAR > CALL_RESERVATION_NEAR + 0.1, "a fresh account registers on its first try");
});

test("no top-up while the balance is at or above the floor", async () => {
  const { s, funding } = fakeAccount(DEFAULT_FLOOR_NEAR);
  await funding.ensure();
  await funding.ensure();
  assert.deepEqual(s.funded, []);
  assert.equal(funding.status.balanceNear, DEFAULT_FLOOR_NEAR);
});

test("below the floor the account is topped back up to the target, rounded up to 0.001 NEAR", async () => {
  const { s, funding } = fakeAccount(0.34954);
  await funding.ensure();
  assert.deepEqual(s.funded, [0.151]);
  assert.ok(s.balance >= DEFAULT_TARGET_NEAR);
  assert.equal(topUpAmount(0.2, 0.25, 0.12), 0);
  assert.equal(topUpAmount(-1, 0.25, 0.12), 0.25, "a negative read counts as empty");
  assert.equal(topUpAmount(Number.NaN, 0.25, 0.12), 0, "an unreadable balance never funds");
});

test("overlapping checks fund once", async () => {
  const { s, funding } = fakeAccount(0);
  await Promise.all([funding.ensure(), funding.ensure(), funding.ensure()]);
  assert.equal(s.funded.length, 1);
  assert.equal(s.reads, 1);
});

test("a failed transfer is reported and thrown, the next check tries again", async () => {
  let fail = true;
  const funded: number[] = [];
  const funding = new Funding({
    balance: async () => 0.05,
    fund: async (near) => {
      if (fail) throw new Error("Sponsor balance too low https://rpc.example/key");
      funded.push(near);
    },
    log: () => {},
  });
  await assert.rejects(funding.ensure(), /Sponsor balance too low/);
  assert.equal(funding.status.lastError, "Sponsor balance too low <url>");
  fail = false;
  await funding.ensure();
  assert.deepEqual(funded, [0.45]);
  assert.equal(funding.status.lastError, null);
});

test("funding levels refuse a floor at or above the target and out of range values", () => {
  assert.deepEqual(fundingLevels(), { targetNear: DEFAULT_TARGET_NEAR, floorNear: DEFAULT_FLOOR_NEAR });
  assert.throws(() => fundingLevels(0.2, 0.2), /AGENT_FLOOR_NEAR/);
  assert.throws(() => fundingLevels(0.2, 0), /AGENT_FLOOR_NEAR/);
  assert.throws(() => fundingLevels(0, 0), /AGENT_FUND_NEAR/);
  assert.throws(() => fundingLevels(6, 1), /AGENT_FUND_NEAR/);
  assert.throws(() => new Funding({ balance: async () => 0, fund: async () => {}, targetNear: 0.1, floorNear: 0.5 }), /AGENT_FLOOR_NEAR/);
});

test("the default floor covers four 300 TGas reservations at the 2026-12-02 gas price", () => {
  const gasPriceYoctoPerGas = 100_000_000; // testnet and mainnet minimum, read 2026-12-02
  const reservationNear = (300e12 * gasPriceYoctoPerGas) / 1e24;
  assert.ok(Math.abs(reservationNear - 0.03) < 1e-12);
  assert.ok(DEFAULT_FLOOR_NEAR >= 4 * reservationNear);
});

test("every registration attempt checks the funding first", async () => {
  const calls: string[] = [];
  const agent = {
    isWhitelisted: async () => {
      calls.push("whitelist");
      return null;
    },
    register: async () => {
      calls.push("register");
      return true;
    },
    accountId: () => "a".repeat(64),
  };
  await registerOnce(agent as never, { ensure: async () => void calls.push("fund") });
  assert.deepEqual(calls, ["fund", "whitelist", "register"]);
  await assert.rejects(
    registerOnce(agent as never, {
      ensure: async () => {
        throw new Error("no NEAR");
      },
    }),
    /no NEAR/,
  );
  assert.equal(calls.filter((c) => c === "register").length, 1, "no register call without funding");
});

test("sweep: stop, unregister, then delete the account in that order", async () => {
  const steps: string[] = [];
  const result = await sweep({
    stop: async () => void steps.push("stop"),
    unregister: async () => void steps.push("unregister"),
    deleteAccount: async () => void steps.push("delete"),
    log: () => {},
  });
  assert.deepEqual(steps, ["stop", "unregister", "delete"]);
  assert.deepEqual(result, { unregistered: true, deleted: true });
});

test("sweep: the account is still deleted when unregister fails (an older contract)", async () => {
  const steps: string[] = [];
  const logs: string[] = [];
  const result = await sweep({
    stop: async () => {
      throw new Error("loop gone");
    },
    unregister: async () => {
      throw new Error("MethodNotFound https://rpc.example/secret");
    },
    deleteAccount: async () => void steps.push("delete"),
    log: (l) => logs.push(l),
  });
  assert.deepEqual(steps, ["delete"]);
  assert.deepEqual(result, { unregistered: false, deleted: true });
  assert.ok(!logs.join("\n").includes("secret"), "no URLs in the public log");
});

test("sweep never throws, even when every step fails", async () => {
  const fail = async () => {
    throw new Error("down");
  };
  assert.deepEqual(await sweep({ stop: fail, unregister: fail, deleteAccount: fail, log: () => {} }), { unregistered: false, deleted: false });
});

test("withDeadline gives the fallback when the run hangs", async () => {
  assert.equal(await withDeadline(() => new Promise<string>(() => {}), 10, "late"), "late");
  assert.equal(await withDeadline(async () => "done", 1000, "late"), "done");
});

function cvmHarness(states: Array<string | undefined>, shutdownFails = false) {
  const s = { clock: 0, removed: 0, shutdowns: 0 };
  return {
    s,
    run: (timeoutMs = 60_000) =>
      stopThenDelete({
        shutdown: async () => {
          s.shutdowns++;
          if (shutdownFails) throw new Error("404");
        },
        state: async () => states.shift(),
        remove: async () => void s.removed++,
        sleep: async (ms) => void (s.clock += ms),
        now: () => s.clock,
        log: () => {},
        timeoutMs,
        pollMs: 5_000,
      }),
  };
}

test("tee delete: shuts the CVM down gracefully and deletes it once stopped", async () => {
  const h = cvmHarness(["running", "stopping", "stopped"]);
  assert.equal(await h.run(), true);
  assert.equal(h.s.shutdowns, 1);
  assert.equal(h.s.removed, 1);
  assert.equal(h.s.clock, 10_000);
});

test("tee delete: deletes anyway after the timeout or a failed shutdown request", async () => {
  const slow = cvmHarness(Array(100).fill("running"));
  assert.equal(await slow.run(20_000), false);
  assert.equal(slow.s.removed, 1);
  const broken = cvmHarness([], true);
  assert.equal(await broken.run(), false);
  assert.equal(broken.s.removed, 1);
});

test("Renewal.stop cancels the next attempt and refuses renewNow", async () => {
  let registers = 0;
  let clock = 0;
  const timers: Array<{ cancelled: boolean }> = [];
  const renewal = new Renewal({
    register: async () => void registers++,
    validUntil: async () => clock + 3_600_000,
    now: () => clock,
    schedule: () => {
      const t = { cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    log: () => {},
  });
  await renewal.start();
  assert.equal(timers.filter((t) => !t.cancelled).length, 1);
  renewal.stop();
  assert.equal(timers.filter((t) => !t.cancelled).length, 0);
  assert.equal(renewal.status.nextAttemptAt, null);
  clock += 10 * 60_000; // past the one minute gap, so only the stop refuses it
  await renewal.renewNow();
  assert.equal(registers, 0);
  assert.equal(timers.filter((t) => !t.cancelled).length, 0, "nothing scheduled after stop");
});

test("Renewal.stop during a registration in flight schedules nothing after it", async () => {
  let clock = 0;
  let release!: () => void;
  let block = false;
  const timers: Array<{ cancelled: boolean }> = [];
  const renewal = new Renewal({
    register: async () => {
      if (block) await new Promise<void>((resolve) => (release = resolve));
    },
    validUntil: async () => clock + 3_600_000,
    now: () => clock,
    schedule: () => {
      const t = { cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    log: () => {},
  });
  await renewal.start();
  clock += 10 * 60_000;
  block = true;
  const attempt = renewal.renewNow();
  renewal.stop();
  release();
  await attempt;
  assert.equal(timers.filter((t) => !t.cancelled).length, 0);
  assert.equal(renewal.status.nextAttemptAt, null);
});

test("TriggerLoop.stop waits for the tick in flight and schedules no new one", async () => {
  let ticks = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const loop = new TriggerLoop({
    book: { refresh: async () => {}, open: () => [], loadLegs: async () => [], scan: () => null } as never,
    reader: {} as never,
    executor: { pausedUntil: undefined, stats: { executed: 0, failed: 0 } } as never,
    tokens: [],
    sessionOpen: () => true,
    nowSec: async () => {
      ticks++;
      await gate;
      return 1n;
    },
    intervalMs: 1,
    log: () => {},
  });
  loop.start();
  await new Promise((r) => setTimeout(r, 5));
  let stopped = false;
  const stopping = loop.stop().then(() => (stopped = true));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(stopped, false, "stop waits for the tick in flight");
  release();
  await stopping;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ticks, 1, "no tick after stop");
  assert.equal(loop.status.ticks, 1);
});
