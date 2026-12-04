import { test } from "node:test";
import assert from "node:assert/strict";

import { accountNearNetwork, assertNearRpcNetwork, checkAccountNetwork, deploymentNearNetwork, NEAR_NETWORKS, nearRpcNetworkCheck, nearSettings, otherNetworkInHost, parseNearNetwork, rpcHost } from "../src/index.ts";

test("the mainnet table holds the mainnet endpoints and accounts", () => {
  const m = NEAR_NETWORKS.mainnet;
  assert.equal(m.network, "mainnet");
  assert.deepEqual(m.rpcUrls, ["https://rpc.mainnet.near.org", "https://rpc.mainnet.fastnear.com", "https://archival-rpc.mainnet.fastnear.com"]);
  assert.equal(m.archivalRpcUrl, "https://archival-rpc.mainnet.fastnear.com");
  assert.equal(m.mpcContractId, "v1.signer");
  assert.equal(m.credentialsDir, "mainnet");
  assert.equal(m.accountSuffix, ".near");
  assert.equal(m.helperUrl, undefined);
});

test("the testnet table keeps the endpoints the code used before, in the measured compose order", () => {
  const t = NEAR_NETWORKS.testnet;
  assert.equal(t.rpcUrls.join(","), "https://rpc.testnet.near.org,https://rpc.testnet.fastnear.com,https://archival-rpc.testnet.fastnear.com");
  assert.equal(t.archivalRpcUrl, "https://archival-rpc.testnet.fastnear.com");
  assert.equal(t.mpcContractId, "v1.signer-prod.testnet");
  assert.equal(t.credentialsDir, "testnet");
  assert.equal(t.accountSuffix, ".testnet");
  assert.equal(t.helperUrl, "https://helper.testnet.near.org/account");
});

test("parseNearNetwork accepts only testnet and mainnet", () => {
  assert.equal(parseNearNetwork("testnet"), "testnet");
  assert.equal(parseNearNetwork("mainnet"), "mainnet");
  for (const bad of ["Mainnet", "main", "near", "", " mainnet", undefined, null, 1]) {
    assert.throws(() => parseNearNetwork(bad), /unknown NEAR network/);
  }
});

test("the deployment's agentTee.network picks the network, testnet when absent", () => {
  assert.equal(deploymentNearNetwork(undefined), "testnet");
  assert.equal(deploymentNearNetwork({ chainId: 46630, agentTee: { contractId: "x.testnet" } }), "testnet");
  assert.equal(deploymentNearNetwork({ agentTee: { network: "mainnet" } }), "mainnet");
  assert.equal(deploymentNearNetwork({}, "mainnet"), "mainnet");
  assert.throws(() => deploymentNearNetwork({ agentTee: { network: "devnet" } }), /unknown NEAR network/);
  assert.throws(() => deploymentNearNetwork({}, "prod"), /unknown NEAR network/);
});

test("NEAR_NETWORK must agree with the deployment file", () => {
  assert.equal(deploymentNearNetwork({ agentTee: { network: "mainnet" } }, "mainnet"), "mainnet");
  assert.equal(deploymentNearNetwork({ agentTee: { network: "testnet" } }, "testnet"), "testnet");
  assert.throws(() => deploymentNearNetwork({ agentTee: { network: "testnet" } }, "mainnet"), /NEAR_NETWORK is mainnet but the deployment file's agentTee.network is testnet/);
  assert.throws(() => deploymentNearNetwork({ agentTee: { network: "mainnet" } }, "testnet"), /disagree|but the deployment file/);
  // An empty NEAR_NETWORK counts as unset.
  assert.equal(deploymentNearNetwork({ agentTee: { network: "mainnet" } }, ""), "mainnet");
});

test("a Robinhood Chain mainnet deployment never defaults to NEAR testnet", () => {
  assert.throws(() => deploymentNearNetwork({ chainId: 4663 }), /needs agentTee.network or NEAR_NETWORK/);
  assert.equal(deploymentNearNetwork({ chainId: 4663, agentTee: { network: "mainnet" } }), "mainnet");
  assert.equal(deploymentNearNetwork({ chainId: 4663 }, "mainnet"), "mainnet");
});

test("nearSettings: table defaults, NEAR_RPC_URL and MPC_CONTRACT_ID overrides", () => {
  assert.deepEqual(nearSettings(undefined, {}), {
    network: "testnet",
    rpcUrls: [...NEAR_NETWORKS.testnet.rpcUrls],
    mpcContractId: "v1.signer-prod.testnet",
  });
  const main = nearSettings({ agentTee: { network: "mainnet" } }, {});
  assert.equal(main.mpcContractId, "v1.signer");
  assert.deepEqual(main.rpcUrls, [...NEAR_NETWORKS.mainnet.rpcUrls]);
  assert.deepEqual(nearSettings(undefined, { NEAR_RPC_URL: " https://a , https://b ,," }).rpcUrls, ["https://a", "https://b"]);
  assert.equal(nearSettings(undefined, { MPC_CONTRACT_ID: "my-mpc.testnet" }).mpcContractId, "my-mpc.testnet");
});

test("an MPC_CONTRACT_ID of the other network is refused", () => {
  assert.throws(() => nearSettings({ agentTee: { network: "mainnet" } }, { MPC_CONTRACT_ID: "v1.signer-prod.testnet" }), /MPC_CONTRACT_ID v1.signer-prod.testnet is a testnet account/);
  assert.throws(() => nearSettings(undefined, { MPC_CONTRACT_ID: "v1.signer" }), /MPC_CONTRACT_ID v1.signer is a mainnet account/);
  assert.throws(() => nearSettings({ agentTee: { network: "testnet" } }, { MPC_CONTRACT_ID: "mpc.near" }), /is a mainnet account/);
});

test("account ids are attributed by suffix, implicit ids belong to neither", () => {
  assert.equal(accountNearNetwork("veilstop-agent-tee-fe2d65.testnet"), "testnet");
  assert.equal(accountNearNetwork("mistline.near"), "mainnet");
  assert.equal(accountNearNetwork("v1.signer"), "mainnet");
  assert.equal(accountNearNetwork("a".repeat(64)), undefined);
  assert.equal(checkAccountNetwork("mainnet", "a".repeat(64), "sponsor"), "a".repeat(64));
  assert.throws(() => checkAccountNetwork("mainnet", "sponsor.testnet", "sponsor"), /sponsor sponsor.testnet is a testnet account, the NEAR network is mainnet/);
});

test("nearSettings: refuses a NEAR_RPC_URL of the other network", () => {
  const mainnet = { agentTee: { network: "mainnet" } };
  assert.throws(() => nearSettings(mainnet, { NEAR_RPC_URL: "https://archival-rpc.testnet.fastnear.com" }), /looks like a testnet RPC, the NEAR network is mainnet/);
  assert.throws(() => nearSettings(mainnet, { NEAR_RPC_URL: "https://rpc.mainnet.near.org,https://rpc.testnet.near.org" }), /testnet RPC/);
  assert.throws(() => nearSettings(undefined, { NEAR_RPC_URL: "https://rpc.mainnet.fastnear.com" }), /looks like a mainnet RPC, the NEAR network is testnet/);
  assert.deepEqual(nearSettings(mainnet, { NEAR_RPC_URL: "https://rpc.mainnet.near.org" }).rpcUrls, ["https://rpc.mainnet.near.org"]);
  assert.deepEqual(nearSettings(undefined, { NEAR_RPC_URL: "https://archival-rpc.testnet.fastnear.com" }).rpcUrls, ["https://archival-rpc.testnet.fastnear.com"]);
});

test("nearSettings: the host decides, never the path, and the message hides the path (F11-02, F11-03)", () => {
  const mainnet = { agentTee: { network: "mainnet" } };
  assert.deepEqual(nearSettings(mainnet, { NEAR_RPC_URL: "https://rpc.mainnet.near.org/?label=was-testnet" }).rpcUrls, ["https://rpc.mainnet.near.org/?label=was-testnet"]);
  assert.deepEqual(nearSettings(mainnet, { NEAR_RPC_URL: "https://near.provider.example/v1/testnet-migration-key" }).rpcUrls.length, 1);
  assert.throws(() => nearSettings(mainnet, { NEAR_RPC_URL: "https://rpc.ankr.com.near_testnet.example/SECRETKEY123" }), (e: Error) => /testnet RPC/.test(e.message) && !e.message.includes("SECRETKEY123"));
  assert.throws(() => nearSettings(mainnet, { NEAR_RPC_URL: "https://near-testnet2.example.org/k/SECRET" }), (e: Error) => !e.message.includes("SECRET"));
  assert.equal(otherNetworkInHost("https://test.rpc.fastnear.com", "mainnet"), undefined); // left to the chain id check
  assert.equal(rpcHost("https://user:pw@rpc.example.org:8443/key?x=1"), "rpc.example.org:8443");
});

function fakeFetch(answers: Record<string, unknown>) {
  return async (url: string) => {
    const a = answers[url];
    if (a instanceof Error) throw a;
    return { ok: true, status: 200, json: async () => ({ result: { chain_id: a } }) };
  };
}

test("assertNearRpcNetwork: asks each RPC its chain id (F11-01)", async () => {
  const f = fakeFetch({ "https://a.example/KEY": "mainnet", "https://b.example": "testnet", "https://c.example": new Error("down") });
  assert.deepEqual(await nearRpcNetworkCheck(["https://a.example/KEY", "https://b.example", "https://c.example"], "mainnet", f), { wrong: ["b.example serves testnet"], unreachable: ["c.example"] });
  await assert.doesNotReject(assertNearRpcNetwork(["https://a.example/KEY", "https://c.example"], "mainnet", f));
  await assert.rejects(assertNearRpcNetwork(["https://a.example/KEY", "https://b.example"], "mainnet", f), /wrong network \(expected mainnet\): b.example serves testnet/);
  await assert.rejects(assertNearRpcNetwork(["https://c.example"], "mainnet", f), /no NEAR RPC answered/);
  await assert.rejects(assertNearRpcNetwork(["https://a.example/KEY"], "testnet", f), (e: Error) => /a.example serves mainnet/.test(e.message) && !e.message.includes("KEY"));
});
