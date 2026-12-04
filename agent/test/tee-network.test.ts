import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { NEAR_NETWORKS } from "@veilstop/shared";

import { accountCreation, coldOwnerId, missingAccountError, networkEnv, splitNetworkFlag, teeAccountIds } from "../scripts/tee-network.ts";
import { teeComposeFile } from "../scripts/tee-compose.ts";
import { KNOWN_MPC_CKD_KEYS } from "../src/mpc-key.ts";

const testnet = NEAR_NETWORKS.testnet;
const mainnet = NEAR_NETWORKS.mainnet;
const hex = () => "abc123";

test("--network is split off the step arguments in both forms", () => {
  assert.deepEqual(splitNetworkFlag(["contract"]), { args: ["contract"], network: undefined });
  assert.deepEqual(splitNetworkFlag(["--network", "mainnet", "upgrade", "x.wasm", "--send"]), { args: ["upgrade", "x.wasm", "--send"], network: "mainnet" });
  assert.deepEqual(splitNetworkFlag(["upgrade", "--network=testnet"]), { args: ["upgrade"], network: "testnet" });
  assert.throws(() => splitNetworkFlag(["contract", "--network"]), /unknown NEAR network/);
  assert.throws(() => splitNetworkFlag(["--network", "prod"]), /unknown NEAR network/);
  assert.throws(() => splitNetworkFlag(["--network", "mainnet", "--network=testnet"]), /given twice/);
});

test("--network names the deployment file and NEAR_NETWORK, which must agree", () => {
  assert.deepEqual(networkEnv(undefined, {}, "/r"), {});
  assert.deepEqual(networkEnv("mainnet", {}, "/r"), { NEAR_NETWORK: "mainnet", DEPLOYMENT_FILE: join("/r", "deployments", "robinhood-mainnet.json") });
  assert.equal(networkEnv("mainnet", { DEPLOYMENT_FILE: "/x/d.json" }, "/r").DEPLOYMENT_FILE, "/x/d.json");
  assert.throws(() => networkEnv("mainnet", { NEAR_NETWORK: "testnet" }, "/r"), /--network mainnet but NEAR_NETWORK is testnet/);
});

test("testnet still creates missing accounts through the helper", () => {
  assert.equal(accountCreation(testnet, "veilstop-agent-tee-abc123.testnet", "agent contract", false), "https://helper.testnet.near.org/account");
  assert.equal(accountCreation(testnet, "veilstop-agent-tee-abc123.testnet", "agent contract", true), undefined);
});

test("mainnet never creates an account through a helper", () => {
  assert.throws(() => accountCreation(mainnet, "mistline-agent.near", "agent contract", false), /never creates accounts: create and fund mistline-agent.near yourself/);
  assert.equal(accountCreation(mainnet, "mistline-agent.near", "agent contract", true), undefined);
  assert.throws(() => accountCreation(mainnet, "veilstop-agent-tee-abc123.testnet", "agent contract", true), /is a testnet account/);
  assert.match(missingAccountError(mainnet, "mistline-owner.near", "owner").message, /owner mistline-owner.near does not exist on NEAR mainnet/);
});

test("testnet generates the contract id with the network suffix and the sponsor owns it until the owner step", () => {
  assert.deepEqual(teeAccountIds(testnet, {}, { sponsorId: "sponsor.testnet" }, hex), { contractId: "veilstop-agent-tee-abc123.testnet", ownerId: "sponsor.testnet" });
  assert.deepEqual(teeAccountIds(testnet, { contractId: "veilstop-agent-tee-fe2d65.testnet", ownerId: "mistline-owner-a34c6c.testnet" }, { sponsorId: "sponsor.testnet" }, hex), {
    contractId: "veilstop-agent-tee-fe2d65.testnet",
    ownerId: "sponsor.testnet",
  });
  assert.equal(coldOwnerId(testnet, undefined, undefined, hex), "mistline-owner-abc123.testnet");
  assert.equal(coldOwnerId(testnet, "mistline-owner-a34c6c.testnet", undefined, hex), "mistline-owner-a34c6c.testnet");
});

test("mainnet requires the contract and owner ids, separate from the sponsor, and generates none", () => {
  const sponsorId = "mistline-sponsor.near";
  assert.throws(() => teeAccountIds(mainnet, {}, { sponsorId }, hex), /agent contract account must be given: set agentTee.contractId in the deployment file or AGENT_CONTRACT_ID/);
  assert.throws(() => teeAccountIds(mainnet, { contractId: "mistline-agent.near" }, { sponsorId }, hex), /owner account must be given/);
  assert.deepEqual(teeAccountIds(mainnet, {}, { contractId: "mistline-agent.near", ownerId: "mistline-owner.near", sponsorId }, hex), {
    contractId: "mistline-agent.near",
    ownerId: "mistline-owner.near",
  });
  assert.throws(() => teeAccountIds(mainnet, { contractId: "a.near", ownerId: "o.near" }, { contractId: "b.near", sponsorId }, hex), /AGENT_CONTRACT_ID b.near differs/);
  assert.throws(() => teeAccountIds(mainnet, { contractId: "a.near", ownerId: sponsorId }, { sponsorId }, hex), /owner must not be the sponsor/);
  assert.throws(() => teeAccountIds(mainnet, { contractId: "a.testnet", ownerId: "o.near" }, { sponsorId }, hex), /is a testnet account/);
  assert.throws(() => teeAccountIds(mainnet, { contractId: "a.near", ownerId: "o.near" }, { sponsorId: "s.testnet" }, hex), /sponsor s.testnet is a testnet account/);
  assert.throws(() => coldOwnerId(mainnet, undefined, undefined, hex), /OWNER_ACCOUNT_ID/);
  assert.equal(coldOwnerId(mainnet, undefined, "cold.near", hex), "cold.near");
});

test("the compose names a deployment file only when it is not the testnet default", () => {
  const input = {
    image: `docker.io/veils26/veilstop-agent@sha256:${"a".repeat(64)}`,
    agentContractId: "veilstop-agent-tee-fe2d65.testnet",
    mpcContractId: "v1.signer-prod.testnet",
    mpcCkdPublicKey: KNOWN_MPC_CKD_KEYS["v1.signer-prod.testnet"],
    nearRpc: testnet.rpcUrls.join(","),
    robinhoodRpc: "https://rpc.testnet.chain.robinhood.com",
    supabaseUrl: "https://example.supabase.co",
  };
  const plain = teeComposeFile(input);
  assert.equal(teeComposeFile({ ...input, deploymentFile: undefined }), plain);
  assert.ok(!plain.includes("DEPLOYMENT_FILE"));
  assert.ok(plain.includes("      NEAR_RPC_URL: https://rpc.testnet.near.org,https://rpc.testnet.fastnear.com,https://archival-rpc.testnet.fastnear.com\n"));
  const main = teeComposeFile({ ...input, deploymentFile: "/app/deployments/robinhood-mainnet.json" });
  assert.ok(main.includes("      SUPABASE_URL: https://example.supabase.co\n      DEPLOYMENT_FILE: /app/deployments/robinhood-mainnet.json\n"));
});
