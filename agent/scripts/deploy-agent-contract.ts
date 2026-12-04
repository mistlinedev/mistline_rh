// Deploys the Veilstop agent contract to NEAR testnet in local mode. Idempotent: rerunning it
// reuses the accounts, redeploys only when the wasm changed and skips init once done.
//
// Accounts come from the NEAR testnet helper (10 NEAR each). Keys are written to
// ~/.near-credentials/testnet before the helper funds the account, then agent/.env is written.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Account, JsonRpcProvider, KeyPair } from "near-api-js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";

// Testnet only by design (faucet accounts, mock measurements). The mainnet TEE contract is deployed
// with npm run tee -- contract --network mainnet.
if (process.env.NEAR_NETWORK && process.env.NEAR_NETWORK !== "testnet") throw new Error(`deploy-agent-contract is testnet only, NEAR_NETWORK is ${process.env.NEAR_NETWORK}`);
const RPC = "https://rpc.testnet.near.org";
const HELPER = "https://helper.testnet.near.org/account";
const MPC = "v1.signer-prod.testnet";
const SEVEN_DAYS_MS = String(7 * 24 * 3_600_000);
const WASM = new URL("../../near-agent-contract/build/veilstop_agent_contract.wasm", import.meta.url);
const ENV = new URL("../.env", import.meta.url);
const CREDS = join(homedir(), ".near-credentials", "testnet");
const TGAS_100 = 100_000_000_000_000n;
const ZERO48 = "00".repeat(48);
const MOCK_MEASUREMENTS = {
  rtmrs: { mrtd: ZERO48, rtmr0: ZERO48, rtmr1: ZERO48, rtmr2: ZERO48 },
  key_provider_event_digest: ZERO48,
  app_compose_hash_payload: "00".repeat(32),
};
const MOCK_PPID = "00".repeat(16);

const provider = new JsonRpcProvider({ url: RPC });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readEnv(): Record<string, string> {
  if (!existsSync(ENV)) return {};
  return Object.fromEntries(
    readFileSync(ENV, "utf8")
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("#") && line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

async function ensureAccount(accountId: string): Promise<Account> {
  const file = join(CREDS, `${accountId}.json`);
  if (!existsSync(file)) {
    const keyPair = KeyPair.fromRandom("ed25519");
    mkdirSync(CREDS, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ account_id: accountId, public_key: keyPair.getPublicKey().toString(), private_key: keyPair.toString() }),
      { mode: 0o600 },
    );
    const response = await fetch(HELPER, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newAccountId: accountId, newAccountPublicKey: keyPair.getPublicKey().toString() }),
    });
    if (!response.ok) throw new Error(`helper refused ${accountId}: ${response.status}`);
    console.log(`created ${accountId} through the testnet helper`);
  }
  const { private_key } = JSON.parse(readFileSync(file, "utf8"));
  const account = new Account(accountId, provider, private_key);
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

const env = readEnv();
const suffix = randomBytes(3).toString("hex");
const ownerId = env.SPONSOR_ACCOUNT_ID || `veilstop-owner-${suffix}.testnet`;
const contractId = env.AGENT_CONTRACT_ID || `veilstop-agent-${suffix}.testnet`;

const owner = await ensureAccount(ownerId);
const contract = await ensureAccount(contractId);

const wasm = new Uint8Array(readFileSync(WASM));
const wasmHash = bs58.encode(sha256(wasm));
const state = await contract.getState();
if (state.codeHash !== wasmHash) {
  await contract.deployContract(wasm);
  console.log(`deployed wasm ${wasmHash} to ${contractId}`);
} else {
  console.log(`${contractId} already runs wasm ${wasmHash}`);
}

const info = await provider
  .callFunction({ contractId, method: "get_contract_info", args: {} })
  .catch(() => null);
if (!info) {
  await contract.callFunction({
    contractId,
    methodName: "new",
    args: {
      requires_tee: false,
      attestation_expiration_time_ms: SEVEN_DAYS_MS,
      owner_id: ownerId,
      mpc_contract_id: MPC,
    },
    gas: TGAS_100,
  });
  console.log("initialized in local mode");
}

await owner.callFunction({ contractId, methodName: "approve_measurements", args: { measurements: MOCK_MEASUREMENTS }, gas: TGAS_100 });
await owner.callFunction({ contractId, methodName: "approve_ppids", args: { ppids: [MOCK_PPID] }, gas: TGAS_100 });
console.log("mock measurements and PPID approved for local mode");

if (!env.AGENT_CONTRACT_ID) {
  const ownerKey = JSON.parse(readFileSync(join(CREDS, `${ownerId}.json`), "utf8")).private_key;
  writeFileSync(
    ENV,
    [
      "# Written by scripts/deploy-agent-contract.ts. Local development only, never commit.",
      `AGENT_CONTRACT_ID=${contractId}`,
      `SPONSOR_ACCOUNT_ID=${ownerId}`,
      `SPONSOR_PRIVATE_KEY=${ownerKey}`,
      "AGENT_LOCAL_MODE=true",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  console.log("wrote agent/.env");
}

console.log(JSON.stringify(await provider.callFunction({ contractId, method: "get_contract_info", args: {} })));
