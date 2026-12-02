import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

import { parseSessionPolicy } from "./session.ts";

const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) dotenv.config({ path: envFile, quiet: true });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

function nonNegative(name: string, fallback: string): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of at least 0`);
  return value;
}

// One or more NEAR RPC URLs, comma separated, tried in order. A TEE shares its egress IP with other
// CVMs, so a single free RPC rate limits it.
const nearRpcUrls = (process.env.NEAR_RPC_URL ?? "https://rpc.testnet.near.org")
  .split(",")
  .map((url) => url.trim())
  .filter(Boolean);

/** Robinhood Chain testnet only until mainnet is approved. */
export const config = {
  agentContractId: required("AGENT_CONTRACT_ID"),
  sponsorAccountId: required("SPONSOR_ACCOUNT_ID"),
  sponsorPrivateKey: required("SPONSOR_PRIVATE_KEY"),
  nearNetwork: "testnet" as const,
  mpcContractId: process.env.MPC_CONTRACT_ID ?? "v1.signer-prod.testnet",
  nearRpcUrls,
  nearRpcUrl: nearRpcUrls[0],
  robinhoodRpcUrl: process.env.ROBINHOOD_RPC_URL ?? "https://rpc.testnet.chain.robinhood.com",
  /** Local mode derives a fixed agent account from the sponsor key. Never set in a TEE. */
  localMode: process.env.AGENT_LOCAL_MODE === "true",
  port: Number(process.env.PORT ?? "3140"),
  /** Deployment addresses written by ops/scripts/deploy-testnet.ts. */
  deploymentFile: process.env.DEPLOYMENT_FILE ?? fileURLToPath(new URL("../../deployments/robinhood-testnet.json", import.meta.url)),
  /** Supabase reads use the service role key, which bypasses row level security. */
  supabaseUrl: process.env.SUPABASE_URL ?? "",
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  /** Local ciphertext file used when Supabase is not configured. */
  orderStoreFile: fileURLToPath(new URL(process.env.ORDER_STORE_FILE ?? "../../.local/orders.jsonl", import.meta.url)),
  sessionPolicy: parseSessionPolicy(process.env.SESSION_POLICY),
  pollMs: Number(process.env.POLL_MS ?? "5000"),
  /** Orders worth less than this many USD (USDG counted at one dollar) are not filled. */
  minNotionalUsd: nonNegative("MIN_NOTIONAL_USD", "1"),
  /** Flat wait after a failed simulation, which costs no signature. */
  simulationRetryMs: nonNegative("SIMULATION_RETRY_MS", "5000"),
  /** Set to false to run the agent without the trigger loop (Stage 2 behaviour). */
  triggerLoop: process.env.TRIGGER_LOOP !== "false",
};

/** Must equal ROBINHOOD_SIGNING_PATH in near-agent-contract/src/veilstop.rs. */
export const ROBINHOOD_SIGNING_PATH = "veilstop-robinhood-1";
