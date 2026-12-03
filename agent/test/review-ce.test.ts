// Code review fixes on the liveness and measurements branches: shutdown waits for NEAR sends in
// flight, delete falls back when the contract has no prune_agent, the MPC key check times out per
// RPC, the compose hash uses the raw bytes, and the TEE compose keeps its env list and grace period.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { extractAllowedEnvs } from "@neardefi/shade-agent-cli/dist/src/utils/measurements.js";

import { Funding } from "../src/funding.ts";
import { Renewal } from "../src/registration.ts";
import { sweep } from "../src/sweep.ts";
import { UNREGISTER_GAS } from "../src/agent.ts";
import { checkMpcCkdKey, KNOWN_MPC_CKD_KEYS, MpcKeyPinError } from "../src/mpc-key.ts";
import { appComposeHash } from "../scripts/measurements-recipe.ts";
import { isMissingMethod, removeListedAgents } from "../scripts/tee-agents.ts";
import { teeComposeFile } from "../scripts/tee-compose.ts";

const TESTNET_KEY = KNOWN_MPC_CKD_KEYS["v1.signer-prod.testnet"];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("C1: Funding.stop waits for a sponsor transfer in flight and refuses later checks", async () => {
  const transfer = deferred();
  const events: string[] = [];
  const funding = new Funding({
    balance: async () => 0,
    fund: async () => {
      events.push("fund sent");
      await transfer.promise;
      events.push("fund landed");
    },
    log: () => undefined,
  });
  const ensure = funding.ensure();
  await new Promise((r) => setImmediate(r));
  let stopped = false;
  const stop = funding.stop().then(() => {
    stopped = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false, "stop must not resolve while the transfer is in flight");
  transfer.resolve();
  await stop;
  await ensure;
  assert.deepEqual(events, ["fund sent", "fund landed"]);
  await assert.rejects(funding.ensure(), /funding stopped/);
});

test("C1: Renewal.stop waits for a register_agent in flight", async () => {
  const register = deferred();
  let run: (() => Promise<void>) | undefined;
  const renewal = new Renewal({
    register: () => register.promise,
    validUntil: async () => Date.now() + 3_600_000,
    schedule: (r) => {
      run = r;
      return () => undefined;
    },
    log: () => undefined,
  });
  await renewal.start();
  assert.ok(run);
  const attempt = run();
  let stopped = false;
  const stop = renewal.stop().then(() => {
    stopped = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false);
  register.resolve();
  await stop;
  await attempt;
  assert.equal(renewal.status.nextAttemptAt, null, "no attempt is scheduled after the stop");
});

test("C1: the sweep unregisters and deletes only after the in-flight top-up and registration settled", async () => {
  const transfer = deferred();
  const register = deferred();
  const order: string[] = [];
  const funding = new Funding({
    balance: async () => 0,
    fund: async () => {
      await transfer.promise;
      order.push("top-up landed");
    },
    log: () => undefined,
  });
  void funding.ensure();
  const boot = register.promise.then(() => {
    order.push("register landed");
  });
  const sweeping = sweep({
    stop: async () => {
      await Promise.all([funding.stop(), boot]);
    },
    unregister: async () => {
      order.push("unregister");
    },
    deleteAccount: async () => {
      order.push("delete");
    },
    log: () => undefined,
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, []);
  register.resolve();
  transfer.resolve();
  const result = await sweeping;
  assert.deepEqual(result, { unregistered: true, deleted: true });
  assert.deepEqual(order.slice(-2), ["unregister", "delete"]);
  assert.equal(order.length, 4);
});

test("C4: unregister_agent attaches 10 TGas", () => {
  assert.equal(UNREGISTER_GAS, 10_000_000_000_000n);
});

test("C3: delete falls back to remove_agent when the contract has no prune_agent", async () => {
  const calls: string[] = [];
  const left = await removeListedAgents(
    [
      { account_id: "a.testnet", validity: "Valid" },
      { account_id: "b.testnet", validity: { Invalid: "Expired" } },
    ],
    async (method, id) => {
      calls.push(`${method} ${id}`);
      if (method === "prune_agent") throw new Error("Server error: FunctionCallError(MethodResolveError(MethodNotFound))");
    },
    () => undefined,
  );
  assert.deepEqual(calls, ["remove_agent a.testnet", "prune_agent b.testnet", "remove_agent b.testnet"]);
  assert.deepEqual(left, []);
});

test("C3: other prune errors are not retried as remove_agent and never throw", async () => {
  const calls: string[] = [];
  const left = await removeListedAgents(
    [{ account_id: "b.testnet", validity: "Expired" }],
    async (method, id) => {
      calls.push(`${method} ${id}`);
      throw new Error("Exceeded the prepaid gas");
    },
    () => undefined,
  );
  assert.deepEqual(calls, ["prune_agent b.testnet"]);
  assert.deepEqual(left, ["b.testnet"]);
  assert.equal(isMissingMethod(new Error("CodeDoesNotExist")), true);
  assert.equal(isMissingMethod(new Error("Smart contract panicked: Agent not registered")), false);
});

test("E2: an RPC that hangs counts as failed after the per-source timeout", async () => {
  const hang = { url: "https://hang.example", read: () => new Promise<unknown>(() => undefined) };
  const ok = { url: "https://ok.example", read: async () => TESTNET_KEY };
  assert.equal(await checkMpcCkdKey(TESTNET_KEY, [hang, ok], 20), 1);
  await assert.rejects(checkMpcCkdKey(TESTNET_KEY, [hang], 20), (e: unknown) => e instanceof Error && !(e instanceof MpcKeyPinError) && /no answer within/.test(e.message));
});

test("E3: the compose hash uses the raw bytes when present, else the re-serialised copy", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const raw = '{"name":"x", "manifest_version":2}';
  const pretty = `${JSON.stringify(JSON.parse(raw), null, 2)}\n`;
  assert.deepEqual(appComposeHash(raw, pretty, sha), { hash: sha(raw), verbatim: true });
  assert.deepEqual(appComposeHash(undefined, pretty, sha), { hash: sha('{"name":"x","manifest_version":2}'), verbatim: false });
});

test("E7: the TEE compose passes only secrets as allowed envs and keeps the 60 s grace period", () => {
  const text = teeComposeFile({
    image: `docker.io/veils26/veilstop-agent@sha256:${"a".repeat(64)}`,
    agentContractId: "veilstop-agent-tee-fe2d65.testnet",
    mpcContractId: "v1.signer-prod.testnet",
    mpcCkdPublicKey: TESTNET_KEY,
    nearRpc: "https://rpc.testnet.near.org",
    robinhoodRpc: "https://rpc.testnet.chain.robinhood.com",
    supabaseUrl: "https://example.supabase.co",
  });
  const dir = mkdtempSync(join(tmpdir(), "tee-compose-"));
  const file = join(dir, "docker-compose.tee.yaml");
  writeFileSync(file, text, "utf8");
  const allowed = extractAllowedEnvs(file) as string[];
  assert.ok(!allowed.includes("MPC_CKD_PUBLIC_KEY"), "the MPC key is measured, not a host secret");
  assert.ok(!allowed.includes("AGENT_LOCAL_MODE"), "the host cannot switch the agent to local mode");
  assert.deepEqual([...allowed].sort(), ["SPONSOR_ACCOUNT_ID", "SPONSOR_PRIVATE_KEY", "SUPABASE_SERVICE_ROLE_KEY"]);
  assert.match(text, /^ {4}stop_grace_period: 60s$/m);
});
