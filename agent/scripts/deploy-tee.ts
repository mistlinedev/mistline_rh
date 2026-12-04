// Deploys the Veilstop agent into a Phala Cloud TEE (Intel TDX through dstack) behind a new agent
// contract that requires a real attestation. A contract is TEE or local for life, so the TEE run
// gets its own contract, and with it a new order key and a new Robinhood Chain agent address.
//
// Steps, in order (state is kept in the deployment file under agentTee):
//   npm run tee -- contract   create, deploy and initialise the TEE agent contract, approve PPIDs
//   (cd ops && npm run set-agent -- <evm address>)   point the escrow at the new agent address
//   npm run tee -- image      build and push the image, write docker-compose.tee.yaml
//   npm run tee -- phala      deploy the CVM to Phala Cloud
//   npm run tee -- approve [--allow-unreproduced]   read the CVM's TCB info, check it against
//                             the dstack-mr reproduction (npm run measurements -- --record
//                             --no-chain), approve its measurements
//   npm run tee -- delete     shut the CVM down gracefully (the agent sweeps its NEAR back to the
//                             sponsor), delete it (it bills per hour), prune or remove its agents
//   npm run tee -- prune [--send]   prune_agent every agent the contract marks invalid
//   npm run tee -- upgrade [wasm] [--send]   upgrade the agent contract code through update_contract
//                             and migrate, owner signed. Without --send it only prints the checks.
//   npm run tee -- rotate [--send] [--wait]   start the next order key version (owner signed), with
//                             --wait poll until an agent publishes it and pin it for npm run sync
//
// The NEAR network is agentTee.network of the deployment file (testnet when absent). Pick the file
// with DEPLOYMENT_FILE or `--network mainnet` (deployments/robinhood-mainnet.json), anywhere in the
// arguments. On mainnet nothing is created through a faucet: the agent contract, owner and sponsor
// accounts must exist, with their ids in agentTee or AGENT_CONTRACT_ID, OWNER_ACCOUNT_ID and
// SPONSOR_ACCOUNT_ID, and the contract and owner keys in ~/.near-credentials/mainnet.
//
// shade-agent-cli 2.4.0 only ships RTMRs for dstack 0.5.7 and 0.5.8, Phala's KMS no longer allows
// 0.5.8, and Phala now fills app-compose defaults the CLI does not hash. So the CVM is deployed
// first and the approve step reads what it measured: the static RTMRs (mrtd, rtmr0 to rtmr2) of
// the OS image and the app compose, which must carry the local compose file byte for byte. The
// agent keeps retrying registration until they are approved. Phala's API is not trusted for this:
// the contract still checks Intel's signed quote against them, so wrong values only block
// registration. npm run measurements recomputes the RTMRs with dstack-mr from the public OS image,
// and the approve step refuses RTMRs that differ from that record, or no record at all unless
// --allow-unreproduced is passed.
import "./tee-args.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Account, actions, JsonRpcProvider, KeyPair, type KeyPairString } from "near-api-js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { assertNearRpcNetwork, NEAR_NETWORKS } from "@veilstop/shared";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createClient, encryptEnvVars } from "@phala/cloud";
import { buildAppComposeForDeploy, extractAllowedEnvs } from "@neardefi/shade-agent-cli/dist/src/utils/measurements.js";
import { getPpids } from "@neardefi/shade-agent-cli/dist/src/utils/ppids.js";

import { config, ROBINHOOD_SIGNING_PATH } from "../src/config.ts";
import { evm } from "../src/evm.ts";
import { stopThenDelete } from "../src/sweep.ts";
import { CKD_DOMAIN_ID } from "../src/ckd.ts";
import { KNOWN_MPC_CKD_KEYS } from "../src/mpc-key.ts";
import { agreedMpcCkdKey, teeComposeFile } from "./tee-compose.ts";
import { checkAgainstReproduced } from "./measurements-recipe.ts";
import { removeListedAgents } from "./tee-agents.ts";
import { accountCreation, coldOwnerId, missingAccountError, teeAccountIds } from "./tee-network.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DEPLOYMENT = config.deploymentFile;
const NET = NEAR_NETWORKS[config.nearNetwork];
// The TEE reads the deployment file baked into the image. The testnet file is its default, so only
// another file is named in the compose (and the testnet compose stays as it was).
const IMAGE_DEPLOYMENT_FILE = basename(DEPLOYMENT) === "robinhood-testnet.json" ? undefined : `/app/deployments/${basename(DEPLOYMENT)}`;
const COMPOSE = fileURLToPath(new URL("../docker-compose.tee.yaml", import.meta.url));
// The app compose Phala built and the CVM measured, kept for audit next to the compose file.
const APP_COMPOSE = fileURLToPath(new URL("../app-compose.tee.json", import.meta.url));
// The same app compose byte for byte as Phala served it. Its sha256 is the approved compose hash, so
// npm run measurements hashes this file instead of a re-serialised copy.
const APP_COMPOSE_RAW = fileURLToPath(new URL("../app-compose.tee.raw.json", import.meta.url));
const WASM = join(ROOT, "near-agent-contract", "build", "veilstop_agent_contract.wasm");
const CREDS = join(homedir(), ".near-credentials", NET.credentialsDir);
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
// The public RPC of the deployment's chain, never ROBINHOOD_RPC_URL from agent/.env (a provider URL).
const ROBINHOOD_RPC = config.robinhoodChain.rpcUrls.default.http[0];
// Failover list: from Phala's shared egress IPs FastNEAR's free tier answered every other call
// with a 429.
const NEAR_RPC = NET.rpcUrls.join(",");

const provider = new JsonRpcProvider({ url: config.nearRpcUrl });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Deployment = Record<string, any> & { agentTee?: Record<string, any> };
const readDeployment = (): Deployment => JSON.parse(readFileSync(DEPLOYMENT, "utf8"));
const saveDeployment = (d: Deployment) => writeFileSync(DEPLOYMENT, `${JSON.stringify(d, null, 2)}\n`, "utf8");

function credential(accountId: string): KeyPairString {
  return JSON.parse(readFileSync(join(CREDS, `${accountId}.json`), "utf8")).private_key as KeyPairString;
}

/** The account with its key from CREDS. Creates it through the testnet helper, never on mainnet. */
async function ensureAccount(accountId: string, label: string): Promise<Account> {
  const file = join(CREDS, `${accountId}.json`);
  const helper = accountCreation(NET, accountId, label, existsSync(file));
  if (helper) {
    const keyPair = KeyPair.fromRandom("ed25519");
    mkdirSync(CREDS, { recursive: true });
    // The key is on disk before the account exists, so a crash cannot lose a funded account.
    writeFileSync(file, JSON.stringify({ account_id: accountId, public_key: keyPair.getPublicKey().toString(), private_key: keyPair.toString() }), { mode: 0o600 });
    const res = await fetch(helper, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newAccountId: accountId, newAccountPublicKey: keyPair.getPublicKey().toString() }),
    });
    if (!res.ok) throw new Error(`helper refused ${accountId}: HTTP ${res.status}`);
    console.log(`created ${accountId} through the ${NET.network} helper`);
  }
  const account = new Account(accountId, provider, credential(accountId));
  // Only a helper-created account needs time to appear. Without a helper it exists or it is an error.
  for (let i = 0; i < (NET.helperUrl ? 30 : 1); i++) {
    try {
      await account.getState();
      return account;
    } catch {
      if (NET.helperUrl) await sleep(2000);
    }
  }
  throw NET.helperUrl ? new Error(`${accountId} did not appear on chain`) : missingAccountError(NET, accountId, label);
}

/** Throws unless `accountId` exists on chain. Used for the sponsor, whose key is in agent/.env. */
async function requireOnChain(accountId: string, label: string): Promise<void> {
  await provider.viewAccount({ accountId }).catch(() => {
    throw missingAccountError(NET, accountId, label);
  });
}

async function stepContract() {
  const wasm = new Uint8Array(readFileSync(WASM));
  const wasmHash = bs58.encode(sha256(wasm));
  // On mainnet only the reproducible build named in EXPECTED_CODE_HASH may go out, checked before
  // anything is written or read from the network (audit F10-10).
  if (NET.network === "mainnet" && process.env.EXPECTED_CODE_HASH !== wasmHash) {
    throw new Error(`the wasm in ${WASM} has code hash ${wasmHash}, set EXPECTED_CODE_HASH to the reproducible build's hash (now ${process.env.EXPECTED_CODE_HASH ?? "unset"})`);
  }
  // A first mainnet run starts with no deployment file: the ids come from the environment (audit F10-02).
  const d: Deployment = existsSync(DEPLOYMENT) ? readDeployment() : {};
  d.agentTee ??= {};
  const t = d.agentTee;
  const ids = teeAccountIds(
    NET,
    t,
    { contractId: process.env.AGENT_CONTRACT_ID, ownerId: process.env.OWNER_ACCOUNT_ID, sponsorId: config.sponsorAccountId },
    () => randomBytes(3).toString("hex"),
  );
  // Written into the file the image bakes, so the TEE agent picks the same network.
  t.network ??= NET.network;
  t.contractId = ids.contractId;
  t.ownerId = ids.ownerId;
  // The phala step must send this same sponsor into the CVM (audit F10-06).
  t.sponsorId = config.sponsorAccountId;
  saveDeployment(d);

  if (!NET.helperUrl) await requireOnChain(config.sponsorAccountId, "sponsor");
  const contract = await ensureAccount(t.contractId, "agent contract");
  const owner = t.ownerId === config.sponsorAccountId ? new Account(t.ownerId, provider, credential(t.ownerId)) : await ensureAccount(t.ownerId, "owner");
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

/**
 * The MPC CKD domain key to pin in the compose (MAINNET.md M2): read from every NEAR RPC the TEE
 * uses, each must answer the key recorded in KNOWN_MPC_CKD_KEYS.
 */
async function liveMpcCkdKey(): Promise<string> {
  const answers: Array<{ url: string; key: unknown }> = [];
  for (const url of NEAR_RPC.split(",")) {
    const key = await new JsonRpcProvider({ url })
      .callFunction({ contractId: config.mpcContractId, method: "public_key", args: { domain_id: CKD_DOMAIN_ID } })
      .catch((error: unknown) => {
        console.log(`MPC CKD key read on ${url} failed: ${error instanceof Error ? error.message : error}`);
        return undefined;
      });
    if (key !== undefined) answers.push({ url, key });
  }
  const key = agreedMpcCkdKey(KNOWN_MPC_CKD_KEYS[config.mpcContractId], answers, config.mpcContractId);
  console.log(`MPC CKD key ${key} (${answers.length} RPCs agree), pinned in the compose`);
  return key;
}

function docker(args: string[]): string {
  return execFileSync("docker", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

async function stepImage() {
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.contractId || !t.evmAddress) throw new Error("run the contract step first");
  // The Dockerfile copies deployments/ only, so the TEE cannot read a file from anywhere else.
  if (dirname(resolve(DEPLOYMENT)) !== resolve(ROOT, "deployments")) throw new Error(`${DEPLOYMENT} is not in deployments/, the image would not contain it`);
  if (String(d.agent).toLowerCase() !== String(t.evmAddress).toLowerCase()) {
    throw new Error(`the escrow agent in the deployment file is ${d.agent}, run ops set-agent for ${t.evmAddress} first`);
  }
  // Read before the build, so a key that does not check out stops the step before a push.
  const mpcCkdPublicKey = await liveMpcCkdKey();
  const tag = `${IMAGE}:${new Date().toISOString().slice(0, 10)}-${randomBytes(2).toString("hex")}`;
  docker(["build", "--platform", "linux/amd64", "-f", "agent/Dockerfile", "-t", tag, "."]);
  docker(["push", tag]);
  const digest = docker(["inspect", "--format", "{{index .RepoDigests 0}}", tag]);
  const image = `docker.io/${digest.replace(/^docker\.io\//, "")}`;
  writeFileSync(
    COMPOSE,
    teeComposeFile({
      image,
      agentContractId: t.contractId,
      mpcContractId: config.mpcContractId,
      mpcCkdPublicKey,
      nearRpc: NEAR_RPC,
      robinhoodRpc: ROBINHOOD_RPC,
      supabaseUrl: config.supabaseUrl,
      deploymentFile: IMAGE_DEPLOYMENT_FILE,
    }),
    "utf8",
  );
  t.mpcCkdPublicKey = mpcCkdPublicKey;
  t.image = image;
  // The measurements record reads these before the first approve writes them (audit F10-01).
  t.dstackVersion ??= DSTACK_VERSION;
  t.instanceType ??= INSTANCE_TYPE;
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
  writeFileSync(APP_COMPOSE_RAW, tcb.app_compose, "utf8");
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
  // The OS registers must be what dstack-mr computes from the public OS image (npm run measurements).
  // Without a record the step fails closed: run npm run measurements -- --record --no-chain first,
  // which needs no approved set on chain.
  if (checkAgainstReproduced(measurements.rtmrs, t.reproduced, DSTACK_VERSION, INSTANCE_TYPE)) {
    console.log(`RTMRs equal the dstack-mr reproduction of ${t.reproduced.at}`);
  } else if (process.argv.slice(3).includes("--allow-unreproduced")) {
    console.log(`no dstack-mr reproduction recorded for dstack ${DSTACK_VERSION} ${INSTANCE_TYPE}, approving anyway (--allow-unreproduced)`);
  } else {
    throw new Error(
      `no dstack-mr reproduction recorded for dstack ${DSTACK_VERSION} ${INSTANCE_TYPE}. Run npm run measurements -- --record --no-chain first, or pass --allow-unreproduced`,
    );
  }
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
  // The public /status URL of this CVM, which npm run sync pins for the site's liveness relay and the
  // VPS watch reads as STATUS_URL.
  const statusUrl = await cvmStatusUrl(client, t.phala.vmUuid, t.phala.appId).catch((error: unknown) => {
    console.log(`could not read the CVM's gateway domain (${error instanceof Error ? error.message : error}), set agentTee.phala.statusUrl by hand`);
    return undefined;
  });
  if (statusUrl) {
    t.phala.statusUrl = statusUrl;
    console.log(`agent status page ${statusUrl}, also the STATUS_URL for the VPS watch`);
  }
  saveDeployment(d);
  console.log(`approved dstack ${DSTACK_VERSION} ${INSTANCE_TYPE} measurements, app compose hash ${composeHash}`);
  console.log(JSON.stringify(measurements.rtmrs, null, 2));
}

/** https://<app id>-3140.<gateway base domain>/status for a CVM, from Phala's CVM info. */
async function cvmStatusUrl(client: ReturnType<typeof createClient>, vmUuid: string, appId: string): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info = (await client.getCvmInfo({ uuid: vmUuid })) as any;
  const base: unknown = info?.gateway?.base_domain ?? info?.gateway_domain;
  if (typeof base !== "string" || !/^dstack-[a-z0-9-]+\.phala\.network$/.test(base)) throw new Error(`unexpected gateway domain ${JSON.stringify(base)}`);
  if (!/^[0-9a-f]{40}$/.test(appId)) throw new Error(`unexpected app id ${appId}`);
  return `https://${appId}-3140.${base}/status`;
}

/** The sponsor's balance in yoctoNEAR, undefined when the read fails. */
async function sponsorBalance(): Promise<bigint | undefined> {
  try {
    return BigInt(((await provider.viewAccount({ accountId: config.sponsorAccountId })) as unknown as { amount: string }).amount);
  } catch {
    return undefined;
  }
}

/**
 * Deletes the CVM. It is shut down gracefully first, so the agent's SIGTERM handler removes it from
 * the agent contract and deletes its NEAR account in favour of the sponsor (agent/src/sweep.ts), and
 * only then deleted. Agents still listed afterwards (a crash, an older image) are pruned when the
 * contract already marks them invalid, else removed by the owner, because a listed entry reads as
 * registered in the app and the watch. Prints the sponsor's balance before and after.
 */
async function stepDelete() {
  const d = readDeployment();
  const t = d.agentTee;
  // --previous deletes the CVM moved to agentTee.previousPhala during an image swap.
  // It leaves the new CVM and every valid agent alone, and prunes only invalid ones.
  if (!t) throw new Error("no agentTee in the deployment file");
  const previous = process.argv.slice(3).includes("--previous");
  const entry = previous ? t.previousPhala : t.phala;
  if (!entry?.vmUuid) throw new Error(previous ? "no agentTee.previousPhala in the deployment file" : "no CVM recorded in the deployment file");
  if (previous && entry.vmUuid === t.phala?.vmUuid) throw new Error("previousPhala names the current CVM");
  const client = createClient({ apiKey: phalaApiKey() });
  const sponsorBefore = await sponsorBalance();
  const uuid: string = entry.vmUuid;
  const graceful = await stopThenDelete({
    shutdown: async () => {
      await client.shutdownCvm({ uuid });
    },
    state: async () => (await client.getCvmState({ uuid })).status,
    remove: async () => {
      await client.deleteCvm({ uuid });
    },
  });
  console.log(`deleted CVM ${uuid}${graceful ? " after a graceful shutdown" : ""}`);
  t.deletedCvms = [...(t.deletedCvms ?? []), uuid];
  if (previous) delete t.previousPhala;
  else delete t.phala;
  saveDeployment(d);
  const agents = await provider.callFunction<{ account_id: string; validity: unknown }[]>({ contractId: t.contractId, method: "get_agents", args: {} });
  if (previous) {
    // The new CVM's agent stays registered. An old agent that did not unregister on shutdown is
    // invalid once approve removed its measurements, so the public prune clears it.
    const invalid = (agents ?? []).filter((a) => a.validity !== "Valid");
    console.log(`${agents?.length ?? 0} agent(s) listed, ${invalid.length} invalid${invalid.length ? ", run npm run tee -- prune --send" : ""}`);
  } else {
    const owner = new Account(t.ownerId, provider, credential(t.ownerId));
    // A contract without prune_agent falls back to the owner's remove_agent (tee-agents.ts).
    const left = await removeListedAgents(agents ?? [], async (methodName, accountId) => {
      await owner.callFunction({ contractId: t.contractId, methodName, args: { account_id: accountId }, gas: TGAS_100 });
    });
    if (left.length > 0) console.log(`${left.length} agent(s) still listed, rerun npm run tee -- prune --send or remove them by hand`);
  }
  const sponsorAfter = await sponsorBalance();
  if (sponsorBefore !== undefined && sponsorAfter !== undefined) {
    console.log(`sponsor ${config.sponsorAccountId}: ${Number(sponsorBefore / 10n ** 21n) / 1000} NEAR before, ${Number(sponsorAfter / 10n ** 21n) / 1000} after`);
  }
}

/**
 * Removes every agent the contract marks invalid (expired attestation, removed measurements or PPID)
 * with the public prune_agent. Dry run by default, --send signs with the sponsor (anyone may prune).
 */
async function stepPrune() {
  const send = process.argv.slice(3).includes("--send");
  const t = readDeployment().agentTee;
  if (!t?.contractId) throw new Error("no agentTee contract in the deployment file");
  const agents = await provider.callFunction<{ account_id: string; validity: unknown }[]>({ contractId: t.contractId, method: "get_agents", args: {} });
  const invalid = (agents ?? []).filter((a) => a.validity !== "Valid");
  console.log(`${agents?.length ?? 0} registered, ${invalid.length} invalid`);
  for (const a of invalid) console.log(`  ${a.account_id} ${JSON.stringify(a.validity)}`);
  if (invalid.length === 0) return;
  if (!send) return console.log("dry run: rerun with --send to call prune_agent for each");
  const sponsor = new Account(config.sponsorAccountId, provider, config.sponsorPrivateKey as KeyPairString);
  for (const a of invalid) {
    await sponsor.callFunction({ contractId: t.contractId, methodName: "prune_agent", args: { account_id: a.account_id }, gas: TGAS_100 });
    console.log(`pruned ${a.account_id}`);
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
  t.pendingOwnerId = coldOwnerId(NET, t.pendingOwnerId, process.env.OWNER_ACCOUNT_ID, () => randomBytes(3).toString("hex"));
  saveDeployment(d);
  const coldId: string = t.pendingOwnerId;
  await ensureAccount(coldId, "owner");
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
  // The CVM gets the sponsor of the env: it must be the one the contract step recorded, and the key
  // must be an access key of that account, or the agent never funds itself (audit F10-06).
  if (t.sponsorId && t.sponsorId !== config.sponsorAccountId) {
    throw new Error(`SPONSOR_ACCOUNT_ID is ${config.sponsorAccountId}, the contract step recorded ${t.sponsorId}`);
  }
  const sponsorKey = KeyPair.fromString(config.sponsorPrivateKey as KeyPairString).getPublicKey().toString();
  await provider.viewAccessKey({ accountId: config.sponsorAccountId, publicKey: sponsorKey }).catch(() => {
    throw new Error(`SPONSOR_PRIVATE_KEY is not an access key of ${config.sponsorAccountId} on NEAR ${NET.network}`);
  });
  const client = createClient({ apiKey: phalaApiKey() });
  // The CLI's deployToPhala aborts when Phala's compose hash differs from its local one, and
  // Phala now fills app-compose defaults the CLI does not know. Phala's hash is what dstack
  // measures, so it is recorded here and the approve step checks the composed file itself.
  const allowedEnvs = extractAllowedEnvs(COMPOSE);
  const provision = await client.provisionCvm({
    // Unique per image, so a new CVM can boot next to the old one during a swap.
    name: `veilstop-agent-${NET.network}-${t.image.split("sha256:")[1]?.slice(0, 8) ?? Date.now().toString(36)}`,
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

// Gas for `migrate`, passed to update_contract in the first 8 bytes. 20 TGas covers the V1 migrate
// (test_update_contract_from_v1); asking for more than the transaction carries fails the upgrade.
const MIGRATE_TGAS = 20n;
const TGAS_300 = 300_000_000_000_000n;

function bs58Sha256(bytes: Uint8Array): string {
  return bs58.encode(sha256(bytes));
}

async function view<T>(contractId: string, method: string): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await provider.callFunction<any>({ contractId, method, args: {} })) as T;
}

/**
 * Upgrades the agent contract's code with `update_contract` (owner only), which deploys the wasm and
 * calls `migrate` in the same receipt chain. Dry run by default. After --send it checks that the
 * account holds the new code hash, that the current order key version and key survived (a V1
 * contract's key becomes version 1) and that the agents are still registered.
 */
async function stepUpgrade() {
  const args = process.argv.slice(3);
  const send = args.includes("--send");
  const wasmPath = args.find((a) => !a.startsWith("--")) ?? WASM;
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.contractId || !t.ownerId) throw new Error("no agentTee contract and owner in the deployment file");
  const wasm = new Uint8Array(readFileSync(wasmPath));
  const newHash = bs58Sha256(wasm);
  const account = (await provider.viewAccount({ accountId: t.contractId })) as unknown as { code_hash: string; amount: string; storage_usage: number };
  const info = await view<{ owner_id: string; requires_tee: boolean }>(t.contractId, "get_contract_info");
  const keyBefore = await view<string | null>(t.contractId, "get_order_public_key");
  // A V1 contract has no get_order_key_version, and migrate makes its key version 1.
  const versionBefore = await view<number>(t.contractId, "get_order_key_version").catch(() => 1);
  const agentsBefore = await view<unknown[]>(t.contractId, "get_agents");
  const yoctoPerByte = 10n ** 19n;
  // The old code's bytes are freed when the new code lands, so storage grows by the size difference.
  const oldCode = await fetch(config.nearRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { request_type: "view_code", finality: "final", account_id: t.contractId } }),
  }).then(async (r) => ((await r.json()) as { result?: { code_base64: string } }).result?.code_base64);
  if (!oldCode) throw new Error("could not read the current contract code");
  const oldSize = Buffer.from(oldCode, "base64").length;
  const storageAfter = BigInt(account.storage_usage) - BigInt(oldSize) + BigInt(wasm.length);
  console.log(`contract ${t.contractId}, requires_tee ${info.requires_tee}, owner ${info.owner_id}`);
  console.log(`code now ${account.code_hash}, new ${newHash} (${wasm.length} bytes from ${wasmPath})`);
  console.log(`balance ${Number(BigInt(account.amount) / 10n ** 21n) / 1000} NEAR, storage ${account.storage_usage} bytes, after the upgrade ${storageAfter} bytes, about ${Number((storageAfter * yoctoPerByte) / 10n ** 21n) / 1000} NEAR locked for storage`);
  if (storageAfter * yoctoPerByte > BigInt(account.amount)) throw new Error("the contract account cannot pay storage for the new code, top it up first");
  console.log(`order key before v${versionBefore} ${keyBefore}, agents before ${agentsBefore.length}`);
  if (info.owner_id !== t.ownerId) throw new Error(`the contract owner is ${info.owner_id}, the deployment file says ${t.ownerId}`);
  if (!existsSync(join(CREDS, `${t.ownerId}.json`))) throw new Error(`no key for ${t.ownerId} in ${CREDS}`);
  if (account.code_hash === newHash) {
    console.log("the contract already runs this code, nothing to do");
    return;
  }
  if (!send) {
    console.log("dry run: rerun with --send to call update_contract");
    return;
  }

  const input = new Uint8Array(8 + wasm.length);
  new DataView(input.buffer).setBigUint64(0, MIGRATE_TGAS, true);
  input.set(wasm, 8);
  const owner = new Account(t.ownerId, provider, credential(t.ownerId));
  const result = await owner.signAndSendTransaction({
    receiverId: t.contractId,
    actions: [actions.functionCall("update_contract", input, TGAS_300, 0n)],
  });
  console.log(`update_contract ${result.transaction.hash}`);

  const after = (await provider.viewAccount({ accountId: t.contractId })) as unknown as { code_hash: string };
  const version = await view<number>(t.contractId, "get_order_key_version");
  const keyAfter = await view<string | null>(t.contractId, "get_order_public_key");
  const agentsAfter = await view<unknown[]>(t.contractId, "get_agents");
  console.log(`code ${after.code_hash}, order key v${version} ${keyAfter}, agents ${agentsAfter.length}`);
  if (after.code_hash !== newHash) throw new Error("the account does not hold the new code");
  if (version !== versionBefore || keyAfter !== keyBefore) throw new Error(`the order key did not survive: v${versionBefore} ${keyBefore} before, v${version} ${keyAfter} after`);
  if (agentsAfter.length !== agentsBefore.length) throw new Error("the agent list changed");
  t.contractCodeHash = newHash;
  t.orderKeyVersion = version;
  saveDeployment(d);
  console.log(`upgrade checked: same order key as version ${version}, same agents`);
}

type OrderKeyView = { version: number; public_key: string | null };

/**
 * Starts a new order key version with `rotate_order_key` (owner only, audit F-08). Dry run by
 * default. A registered agent derives the new key on its next key ring refresh (every 10 minutes)
 * and publishes it with set_order_public_key. With --wait the step polls until that happens (up to
 * 20 minutes) and pins the new version and key in the deployment file, so `npm run sync` passes.
 * Without --wait, rerun the step later: it pins a published key that is not pinned yet.
 */
async function stepRotate() {
  const args = process.argv.slice(3);
  const send = args.includes("--send");
  const wait = args.includes("--wait");
  const d = readDeployment();
  const t = d.agentTee;
  if (!t?.contractId || !t.ownerId) throw new Error("no agentTee contract and owner in the deployment file");
  const info = await view<{ owner_id: string }>(t.contractId, "get_contract_info");
  if (info.owner_id !== t.ownerId) throw new Error(`the contract owner is ${info.owner_id}, the deployment file says ${t.ownerId}`);
  const version = await view<number>(t.contractId, "get_order_key_version");
  const keys = await view<OrderKeyView[]>(t.contractId, "get_order_public_keys");
  const agents = await view<unknown[]>(t.contractId, "get_agents");
  const pinned = t.orderKeyVersion ?? 1;
  console.log(`contract ${t.contractId}, order key v${version}, pinned v${pinned}, agents ${agents.length}`);
  for (const k of keys) console.log(`  v${k.version} ${k.public_key ?? "not published"}`);

  const pin = (k: OrderKeyView) => {
    t.orderKeyVersion = k.version;
    t.orderPublicKey = k.public_key;
    saveDeployment(d);
    console.log(`pinned order key v${k.version} ${k.public_key} in the deployment file, run npm run sync in web/`);
  };
  const current = keys.find((k) => k.version === version);
  if (version > pinned) {
    // A rotation already happened: pin it once published, never rotate twice in one run.
    if (current?.public_key) return pin(current);
    if (!wait) return console.log(`v${version} is not published yet, rerun with --wait or later`);
  } else {
    if (version !== pinned) throw new Error(`the contract is at v${version}, below the pinned v${pinned}`);
    if (agents.length === 0) throw new Error("no registered agent would publish the new key, start the CVM first");
    if (!send) return console.log(`dry run: rerun with --send to call rotate_order_key (v${version} to v${version + 1})`);
    const owner = new Account(t.ownerId, provider, credential(t.ownerId));
    const result = await owner.signAndSendTransaction({
      receiverId: t.contractId,
      actions: [actions.functionCall("rotate_order_key", new TextEncoder().encode("{}"), TGAS_100, 0n)],
    });
    console.log(`rotate_order_key ${result.transaction.hash}`);
    const after = await view<number>(t.contractId, "get_order_key_version");
    if (after !== version + 1) throw new Error(`order key version is ${after} after the rotation, expected ${version + 1}`);
    console.log(`order key v${after} started, v${pinned} stays readable for orders sealed before`);
    if (!wait) return console.log("rerun with --wait to pin the new key once an agent publishes it");
  }

  const target = await view<number>(t.contractId, "get_order_key_version");
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    const latest = (await view<OrderKeyView[]>(t.contractId, "get_order_public_keys")).find((k) => k.version === target);
    if (latest?.public_key) {
      const older = keys.filter((k) => k.version < target);
      if (older.some((k) => k.public_key === latest.public_key)) throw new Error(`v${target} published a key equal to an older version`);
      return pin(latest);
    }
    console.log(`waiting for an agent to publish v${target}...`);
    await sleep(30_000);
  }
  throw new Error(`no agent published v${target} within 20 minutes, check the CVM logs and rerun`);
}

const step = process.argv[2];
const steps: Record<string, () => unknown> = { contract: stepContract, image: stepImage, phala: stepPhala, approve: stepApprove, delete: stepDelete, owner: stepOwner, upgrade: stepUpgrade, rotate: stepRotate, prune: stepPrune };
if (!step || !steps[step]) {
  console.error(`usage: npm run tee -- ${Object.keys(steps).join("|")}`);
  process.exit(1);
}
// Every step reads and signs through config.nearRpcUrl: refuse an RPC that serves the other network
// (NEAR_RPC_URL in agent/.env once pointed a mainnet run at testnet, audit F11-01).
await assertNearRpcNetwork(config.nearRpcUrls, NET.network);
await steps[step]();
