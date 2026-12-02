// Deploys the Veilstop agent into a Phala Cloud TEE (Intel TDX through dstack) behind a new agent
// contract that requires a real attestation. A contract is TEE or local for life, so the TEE run
// gets its own contract, and with it a new order key and a new Robinhood Chain agent address.
//
// Steps, in order (state is kept in deployments/robinhood-testnet.json under agentTee):
//   npm run tee -- contract   create, deploy and initialise the TEE agent contract, approve PPIDs
//   (cd ops && npm run set-agent -- <evm address>)   point the escrow at the new agent address
//   npm run tee -- image      build and push the image, write docker-compose.tee.yaml
//   npm run tee -- phala      deploy the CVM to Phala Cloud
//   npm run tee -- approve    read the CVM's TCB info, check it, approve its measurements
//   npm run tee -- delete     delete the CVM (it bills per hour)
//
// shade-agent-cli 2.4.0 only ships RTMRs for dstack 0.5.7 and 0.5.8, Phala's KMS no longer allows
// 0.5.8, and Phala now fills app-compose defaults the CLI does not hash. So the CVM is deployed
// first and the approve step reads what it measured: the static RTMRs (mrtd, rtmr0 to rtmr2) of
// the OS image and the app compose, which must carry the local compose file byte for byte. The
// agent keeps retrying registration until they are approved. Phala's API is not trusted for this:
// the contract still checks Intel's signed quote against them, so wrong values only block
// registration. Reproducing the RTMRs with dstack-mr is still open.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Account, JsonRpcProvider, KeyPair, type KeyPairString } from "near-api-js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createClient, encryptEnvVars } from "@phala/cloud";
import { buildAppComposeForDeploy, extractAllowedEnvs } from "@neardefi/shade-agent-cli/dist/src/utils/measurements.js";
import { getPpids } from "@neardefi/shade-agent-cli/dist/src/utils/ppids.js";

import { config, ROBINHOOD_SIGNING_PATH } from "../src/config.ts";
import { evm } from "../src/evm.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DEPLOYMENT = join(ROOT, "deployments", "robinhood-testnet.json");
const COMPOSE = fileURLToPath(new URL("../docker-compose.tee.yaml", import.meta.url));
// The app compose Phala built and the CVM measured, kept for audit next to the compose file.
const APP_COMPOSE = fileURLToPath(new URL("../app-compose.tee.json", import.meta.url));
const WASM = join(ROOT, "near-agent-contract", "build", "veilstop_agent_contract.wasm");
const CREDS = join(homedir(), ".near-credentials", "testnet");
const HELPER = "https://helper.testnet.near.org/account";
const IMAGE = `docker.io/${process.env.DOCKERHUB_USERNAME ?? "veils26"}/veilstop-agent`;
// 0.5.8 is refused by Phala's KMS since 2026-11. 0.5.15 is the newest image of the same line.
const DSTACK_VERSION = "0.5.15";
// key-provider event digests of Phala KMS clusters whose root key was checked. Each Phala KMS has
// its own root CA, and a CVM is bound to the KMS its node uses. To add one, fetch
// <kms rpc_endpoint>/prpc/GetMeta?json, check that the public key of its self-signed ca_cert
// equals the "id" in the CVM's key-provider payload, and that is_dev is false.
const KNOWN_KEY_PROVIDER_DIGESTS: Record<string, string> = {
  "83368b43a0fc6f824f5a9220592df85fd30e2d405ecbd253a5c6354af63e6c9b41aec557c38a38e348ab87f9ac8fc68c":
    "Phala KMS digest shipped in shade-agent-cli 2.4.0",
  "1de9cfa982eab350c1c6719fed6f35f9be554d202c26d354e498b0b9e6ad2e6e1e02df3abfa85bd8113c9ea219c16deb":
    "kms.dstack-pha-prod2.phala.network, root CA checked against GetMeta on 2026-11-25",
};
const INSTANCE_TYPE = "tdx.small";
// Logs and system info are public: the agent logs no order data, and public logs let anyone
// watch what the attested build does.
const PUBLIC = { publicLogs: true, publicSysinfo: true };
const SEVEN_DAYS_MS = String(7 * 24 * 3_600_000);
const TGAS_100 = 100_000_000_000_000n;
// Public endpoints only. Everything that is not a secret is written into the compose file, so it
// is part of the measured compose hash and a host cannot point the agent at a lying RPC.
const ROBINHOOD_RPC = "https://rpc.testnet.chain.robinhood.com";
// Failover list: from Phala's shared egress IPs FastNEAR's free tier answered every other call
// with a 429.
const NEAR_RPC = "https://rpc.testnet.near.org,https://rpc.testnet.fastnear.com,https://archival-rpc.testnet.fastnear.com";

const provider = new JsonRpcProvider({ url: config.nearRpcUrl });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Deployment = Record<string, any> & { agentTee?: Record<string, any> };
const readDeployment = (): Deployment => JSON.parse(readFileSync(DEPLOYMENT, "utf8"));
const saveDeployment = (d: Deployment) => writeFileSync(DEPLOYMENT, `${JSON.stringify(d, null, 2)}\n`, "utf8");

function credential(accountId: string): KeyPairString {
  return JSON.parse(readFileSync(join(CREDS, `${accountId}.json`), "utf8")).private_key as KeyPairString;
}

async function ensureAccount(accountId: string): Promise<Account> {
  const file = join(CREDS, `${accountId}.json`);
  if (!existsSync(file)) {
    const keyPair = KeyPair.fromRandom("ed25519");
    mkdirSync(CREDS, { recursive: true });
    // The key is on disk before the account exists, so a crash cannot lose a funded account.
    writeFileSync(file, JSON.stringify({ account_id: accountId, public_key: keyPair.getPublicKey().toString(), private_key: keyPair.toString() }), { mode: 0o600 });
    const res = await fetch(HELPER, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newAccountId: accountId, newAccountPublicKey: keyPair.getPublicKey().toString() }),
    });
    if (!res.ok) throw new Error(`helper refused ${accountId}: HTTP ${res.status}`);
    console.log(`created ${accountId} through the testnet helper`);
  }
  const account = new Account(accountId, provider, credential(accountId));
  for (let i = 0; i < 30; i++) {
    try {
      await account.getState();
      return account;
    } catch {
      await sleep(2000);
    }
  }
  throw new Error(`${accountId} did not appear on chain`);
}

async function stepContract() {
  const d = readDeployment();
  d.agentTee ??= {};
  const t = d.agentTee;
  t.contractId ??= `veilstop-agent-tee-${randomBytes(3).toString("hex")}.testnet`;
  t.ownerId = config.sponsorAccountId;
  saveDeployment(d);

  const contract = await ensureAccount(t.contractId);
  const owner = new Account(t.ownerId, provider, credential(t.ownerId));
  const wasm = new Uint8Array(readFileSync(WASM));
  const wasmHash = bs58.encode(sha256(wasm));
  if ((await contract.getState()).codeHash !== wasmHash) {
    await contract.deployContract(wasm);
    console.log(`deployed wasm ${wasmHash}`);
  }
  const info = await provider.callFunction({ contractId: t.contractId, method: "get_contract_info", args: {} }).catch(() => null);
  if (!info) {
    await contract.callFunction({
      contractId: t.contractId,
      methodName: "new",
      args: { requires_tee: true, attestation_expiration_time_ms: SEVEN_DAYS_MS, owner_id: t.ownerId, mpc_contract_id: config.mpcContractId },
      gas: TGAS_100,
    });
    console.log("initialised with requires_tee true");
  }
  // Phala's PPID list contains an empty string (and the official CLI passes it through, which the
  // contract rejects), so keep only well-formed 16-byte PPIDs.
  const all = await getPpids(true);
  const ppids = all.filter((p) => /^[0-9a-f]{32}$/.test(p));
  if (ppids.length !== all.length) console.log(`dropped ${all.length - ppids.length} malformed PPID(s) from Phala's list`);
  await owner.callFunction({ contractId: t.contractId, methodName: "approve_ppids", args: { ppids }, gas: TGAS_100 });
  console.log(`approved ${ppids.length} Phala PPIDs`);

  const { address } = await evm.deriveAddressAndPublicKey(t.contractId, ROBINHOOD_SIGNING_PATH);
  t.evmAddress = address;
  t.wasmHash = wasmHash;
  saveDeployment(d);
  console.log(`TEE agent contract ${t.contractId}, agent EVM address ${address}`);
  console.log(`Next: cd ops && npm run set-agent -- ${address}`);
}

function docker(args: string[]): string {
  return execFileSync("docker", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

function stepImage() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.contractId || !t.evmAddress) throw new Error("run the contract step first");
  if (String(d.agent).toLowerCase() !== String(t.evmAddress).toLowerCase()) {
    throw new Error(`the escrow agent in the deployment file is ${d.agent}, run ops set-agent for ${t.evmAddress} first`);
  }
  const tag = `${IMAGE}:${new Date().toISOString().slice(0, 10)}-${randomBytes(2).toString("hex")}`;
  docker(["build", "--platform", "linux/amd64", "-f", "agent/Dockerfile", "-t", tag, "."]);
  docker(["push", tag]);
  const digest = docker(["inspect", "--format", "{{index .RepoDigests 0}}", tag]);
  const image = `docker.io/${digest.replace(/^docker\.io\//, "")}`;
  writeFileSync(
    COMPOSE,
    [
      "# Generated by agent/scripts/deploy-tee.ts. Its hash is approved on the agent contract, so any",
      "# change here needs a new approve step. Secrets come in as encrypted Phala env vars.",
      "services:",
      "  veilstop-agent:",
      `    image: ${image}`,
      "    platform: linux/amd64",
      "    container_name: veilstop-agent",
      "    restart: unless-stopped",
      "    ports:",
      '      - "3140:3140"',
      "    volumes:",
      "      - /var/run/dstack.sock:/var/run/dstack.sock",
      "    environment:",
      `      AGENT_CONTRACT_ID: ${t.contractId}`,
      `      MPC_CONTRACT_ID: ${config.mpcContractId}`,
      `      NEAR_RPC_URL: ${NEAR_RPC}`,
      `      ROBINHOOD_RPC_URL: ${ROBINHOOD_RPC}`,
      `      SUPABASE_URL: ${config.supabaseUrl}`,
      "      SESSION_POLICY: always",
      '      MIN_NOTIONAL_USD: "1"',
      '      PORT: "3140"',
      "      SPONSOR_ACCOUNT_ID: ${SPONSOR_ACCOUNT_ID}",
      "      SPONSOR_PRIVATE_KEY: ${SPONSOR_PRIVATE_KEY}",
      "      SUPABASE_SERVICE_ROLE_KEY: ${SUPABASE_SERVICE_ROLE_KEY}",
      "",
    ].join("\n"),
    "utf8",
  );
  t.image = image;
  saveDeployment(d);
  console.log(`pushed ${image}, wrote agent/docker-compose.tee.yaml`);
}

function phalaApiKey(): string {
  const apiKey = process.env.PHALA_CLOUD_API_KEY;
  if (!apiKey) throw new Error("PHALA_CLOUD_API_KEY missing in agent/.env");
  return apiKey;
}

const hex = (value: string, length: number, name: string): string => {
  const h = value.replace(/^0x/, "").toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${length}}$`).test(h)) throw new Error(`${name} is not ${length} hex chars: ${value}`);
  return h;
};

type EventLog = { imr: number; event_type: number; digest: string; event: string; event_payload: string };

async function stepApprove() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.phala?.vmUuid) throw new Error("run the phala step first");
  const client = createClient({ apiKey: phalaApiKey() });
  const attestation = await client.getCvmAttestation({ uuid: t.phala.vmUuid });
  const tcb = attestation.tcb_info;
  if (!tcb) throw new Error(`no TCB info yet (online: ${attestation.is_online}), wait for the CVM to boot and retry`);

  const events = tcb.event_log as EventLog[];
  const single = (name: string): EventLog => {
    const found = events.filter((e) => e.imr === 3 && e.event === name);
    if (found.length !== 1) throw new Error(`expected one ${name} event in RTMR3, found ${found.length}`);
    return found[0];
  };
  // RTMR3 binds the compose hash, the contract checks sha256(app_compose) against it, and the
  // app compose must run exactly the local compose file with the local secret names.
  const composeHash = hex(t.phala.composeHash, 64, "provisioned compose hash");
  const composeEvent = hex(single("compose-hash").event_payload, 64, "compose-hash payload");
  const composeDigest = bytesToHex(sha256(new TextEncoder().encode(tcb.app_compose)));
  if (composeEvent !== composeHash || composeDigest !== composeHash) {
    throw new Error(`compose hash mismatch: provisioned ${composeHash}, RTMR3 ${composeEvent}, app compose ${composeDigest}`);
  }
  const appCompose = JSON.parse(tcb.app_compose);
  const expected = buildAppComposeForDeploy(readFileSync(COMPOSE, "utf8"), extractAllowedEnvs(COMPOSE), PUBLIC);
  const strict = ["docker_compose_file", "allowed_envs", "pre_launch_script", "kms_enabled", "public_logs", "public_sysinfo"];
  for (const key of strict) {
    if (JSON.stringify(appCompose[key]) !== JSON.stringify(expected[key])) {
      throw new Error(`app compose ${key} differs from the local one: ${JSON.stringify(appCompose[key])?.slice(0, 200)}`);
    }
  }
  if (appCompose.local_key_provider_enabled === true) throw new Error("app compose enables the local key provider");
  const other = [...new Set([...Object.keys(appCompose), ...Object.keys(expected)])].filter(
    (key) => !strict.includes(key) && JSON.stringify(appCompose[key]) !== JSON.stringify(expected[key]),
  );
  for (const key of other) console.log(`app compose ${key}: Phala ${JSON.stringify(appCompose[key])}, CLI ${JSON.stringify(expected[key])}`);
  writeFileSync(APP_COMPOSE, `${JSON.stringify(appCompose, null, 2)}\n`, "utf8");
  const keyProvider = hex(single("key-provider").digest, 96, "key-provider digest");
  if (!KNOWN_KEY_PROVIDER_DIGESTS[keyProvider]) {
    const payload = Buffer.from(single("key-provider").event_payload, "hex").toString("utf8");
    throw new Error(`unknown key-provider digest ${keyProvider}, payload ${payload}. Check the KMS root key, see KNOWN_KEY_PROVIDER_DIGESTS`);
  }
  console.log(`key provider: ${KNOWN_KEY_PROVIDER_DIGESTS[keyProvider]}`);

  const measurements = {
    rtmrs: {
      mrtd: hex(tcb.mrtd, 96, "mrtd"),
      rtmr0: hex(tcb.rtmr0, 96, "rtmr0"),
      rtmr1: hex(tcb.rtmr1, 96, "rtmr1"),
      rtmr2: hex(tcb.rtmr2, 96, "rtmr2"),
    },
    key_provider_event_digest: keyProvider,
    app_compose_hash_payload: composeHash,
  };
  const owner = new Account(t.ownerId, provider, credential(t.ownerId));
  await owner.callFunction({ contractId: t.contractId, methodName: "approve_measurements", args: { measurements }, gas: TGAS_100 });
  // Keep exactly one approved set, so a stale image or OS version cannot register later.
  const approved = await provider.callFunction<any[]>({ contractId: t.contractId, method: "get_approved_measurements", args: {} });
  for (const old of approved ?? []) {
    if (JSON.stringify(old) === JSON.stringify(measurements)) continue;
    await owner.callFunction({ contractId: t.contractId, methodName: "remove_measurements", args: { measurements: old }, gas: TGAS_100 });
    console.log(`removed stale measurements for compose ${old.app_compose_hash_payload}`);
  }
  t.measurements = measurements;
  t.composeHash = composeHash;
  t.dstackVersion = DSTACK_VERSION;
  t.instanceType = INSTANCE_TYPE;
  saveDeployment(d);
  console.log(`approved dstack ${DSTACK_VERSION} ${INSTANCE_TYPE} measurements, app compose hash ${composeHash}`);
  console.log(JSON.stringify(measurements.rtmrs, null, 2));
}

async function stepDelete() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.phala?.vmUuid) throw new Error("no CVM recorded in the deployment file");
  const client = createClient({ apiKey: phalaApiKey() });
  await client.deleteCvm({ uuid: t.phala.vmUuid });
  console.log(`deleted CVM ${t.phala.vmUuid}`);
  t.deletedCvms = [...(t.deletedCvms ?? []), t.phala.vmUuid];
  delete t.phala;
  saveDeployment(d);
  // The agent of a deleted CVM stays in get_agents until the owner removes it, and an entry there
  // reads as online in the app and the watch, so every registered agent is removed with its CVM.
  const owner = new Account(t.ownerId, provider, credential(t.ownerId));
  const agents = await provider.callFunction<{ account_id: string }[]>({ contractId: t.contractId, method: "get_agents", args: {} });
  for (const agent of agents ?? []) {
    await owner.callFunction({ contractId: t.contractId, methodName: "remove_agent", args: { account_id: agent.account_id }, gas: TGAS_100 });
    console.log(`removed agent ${agent.account_id}`);
  }
}

// NEAR the sponsor keeps after the owner step, enough for a few agent boots (1.5 NEAR each).
const SPONSOR_KEEP_YOCTO = 4n * 10n ** 24n;

/**
 * Moves ownership of the agent contract off the sponsor (Fable review F-06). The sponsor's key goes
 * into the CVM to fund agent accounts, and the owner can approve any build, so they must not be the
 * same account. Creates a cold owner whose key stays in ~/.near-credentials on this machine, calls
 * update_owner_id, then moves the sponsor's NEAR above SPONSOR_KEEP_YOCTO to the cold owner.
 * Resumable: the new account id is saved before the account is created.
 */
async function stepOwner() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.contractId || !t.ownerId) throw new Error("run the contract step first");
  const sponsorId = config.sponsorAccountId;
  if (t.ownerId !== sponsorId) {
    console.log(`owner ${t.ownerId} is already separate from the sponsor ${sponsorId}`);
    return;
  }
  t.pendingOwnerId ??= `mistline-owner-${randomBytes(3).toString("hex")}.testnet`;
  saveDeployment(d);
  const coldId: string = t.pendingOwnerId;
  await ensureAccount(coldId);
  const sponsor = new Account(sponsorId, provider, credential(sponsorId));
  await sponsor.callFunction({ contractId: t.contractId, methodName: "update_owner_id", args: { owner_id: coldId }, gas: TGAS_100 });
  const info = await provider.callFunction<{ owner_id: string }>({ contractId: t.contractId, method: "get_contract_info", args: {} });
  if (info?.owner_id !== coldId) throw new Error(`owner is ${info?.owner_id} after update_owner_id, expected ${coldId}`);
  t.ownerId = coldId;
  delete t.pendingOwnerId;
  saveDeployment(d);
  console.log(`owner of ${t.contractId} is now ${coldId}`);
  const available = (await sponsor.getState()).balance.available;
  if (available > SPONSOR_KEEP_YOCTO) {
    const amount = available - SPONSOR_KEEP_YOCTO;
    await sponsor.transfer({ receiverId: coldId, amount });
    console.log(`moved ${Number(amount / 10n ** 21n) / 1000} NEAR from the sponsor to ${coldId}`);
  }
}

async function stepPhala() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.image) throw new Error("run the image step first");
  if (t.phala?.vmUuid) throw new Error(`CVM ${t.phala.vmUuid} already exists, run the delete step first`);
  const client = createClient({ apiKey: phalaApiKey() });
  // The CLI's deployToPhala aborts when Phala's compose hash differs from its local one, and
  // Phala now fills app-compose defaults the CLI does not know. Phala's hash is what dstack
  // measures, so it is recorded here and the approve step checks the composed file itself.
  const allowedEnvs = extractAllowedEnvs(COMPOSE);
  const provision = await client.provisionCvm({
    name: "veilstop-agent-testnet",
    instance_type: INSTANCE_TYPE,
    image: `dstack-${DSTACK_VERSION}`,
    kms: "PHALA",
    compose_file: buildAppComposeForDeploy(readFileSync(COMPOSE, "utf8"), allowedEnvs, PUBLIC),
  });
  if (!provision.app_id || !provision.app_env_encrypt_pubkey) throw new Error("provision returned no app ID or env key");
  const secrets: Record<string, string> = {
    SPONSOR_ACCOUNT_ID: config.sponsorAccountId,
    SPONSOR_PRIVATE_KEY: config.sponsorPrivateKey,
    SUPABASE_SERVICE_ROLE_KEY: config.supabaseServiceRoleKey,
  };
  const envVars = allowedEnvs.map((key) => {
    if (!secrets[key]) throw new Error(`no value for allowed env ${key}`);
    return { key, value: secrets[key] };
  });
  const result = await client.commitCvmProvision({
    app_id: provision.app_id,
    compose_hash: provision.compose_hash,
    encrypted_env: await encryptEnvVars(envVars, provision.app_env_encrypt_pubkey),
    env_keys: envVars.map((e) => e.key),
  });
  const vmUuid = result.vm_uuid ?? String(result.id);
  t.phala = {
    vmUuid,
    appId: result.app_id,
    nodeId: provision.node_id,
    composeHash: provision.compose_hash,
    osImageHash: provision.os_image_hash,
    dashboard: `https://cloud.phala.network/dashboard/cvms/${vmUuid}`,
  };
  saveDeployment(d);
  console.log(`deployed CVM ${vmUuid}, app ${result.app_id}, node ${provision.node_id}, compose hash ${provision.compose_hash}`);
  console.log(t.phala.dashboard);
}

const step = process.argv[2];
const steps: Record<string, () => unknown> = { contract: stepContract, image: stepImage, phala: stepPhala, approve: stepApprove, delete: stepDelete, owner: stepOwner };
if (!step || !steps[step]) {
  console.error(`usage: npm run tee -- ${Object.keys(steps).join("|")}`);
  process.exit(1);
}
await steps[step]();
