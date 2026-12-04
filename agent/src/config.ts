import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { nearSettings, robinhoodMainnet, robinhoodTestnet } from "@veilstop/shared";

import { DEFAULT_FLOOR_NEAR, DEFAULT_TARGET_NEAR } from "./funding.ts";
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

/** Deployment addresses written by ops/scripts/deploy-testnet.ts (or ops mainnet deploy). */
const deploymentFile = process.env.DEPLOYMENT_FILE ?? fileURLToPath(new URL("../../deployments/robinhood-testnet.json", import.meta.url));
// The deployment file (baked into the TEE image) names the NEAR network in agentTee.network, testnet
// when absent. A missing file only happens in tests and local runs without the trigger loop.
const deployment: { chainId?: number } | undefined = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : undefined;

// One or more NEAR RPC URLs, comma separated, tried in order. A TEE shares its egress IP with other
// CVMs, so a single free RPC rate limits it. NEAR_NETWORK, when set, must agree with the file.
const near = nearSettings(deployment, process.env);

const robinhoodChain = deployment?.chainId === robinhoodMainnet.id ? robinhoodMainnet : robinhoodTestnet;

export const config = {
  agentContractId: required("AGENT_CONTRACT_ID"),
  sponsorAccountId: required("SPONSOR_ACCOUNT_ID"),
  sponsorPrivateKey: required("SPONSOR_PRIVATE_KEY"),
  nearNetwork: near.network,
  mpcContractId: near.mpcContractId,
  /** Pinned CKD domain public key of the MPC network, required in a TEE (see mpc-key.ts). */
  mpcCkdPublicKey: process.env.MPC_CKD_PUBLIC_KEY,
  nearRpcUrls: near.rpcUrls,
  nearRpcUrl: near.rpcUrls[0],
  /** Robinhood Chain of the deployment file, testnet when there is none. */
  robinhoodChain,
  robinhoodRpcUrl: process.env.ROBINHOOD_RPC_URL ?? robinhoodChain.rpcUrls.default.http[0],
  /** Local mode derives a fixed agent account from the sponsor key. Never set in a TEE. */
  localMode: process.env.AGENT_LOCAL_MODE === "true",
  port: Number(process.env.PORT ?? "3140"),
  deploymentFile,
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
  /** How often the agent checks the agent contract for a rotated order key version (audit F-08). */
  orderKeyRefreshMs: Math.max(60_000, nonNegative("ORDER_KEY_REFRESH_MS", "600000")),
  /** NEAR the sponsor tops the agent account up to (was a flat 1.5 per boot), see funding.ts. */
  fundTargetNear: nonNegative("AGENT_FUND_NEAR", String(DEFAULT_TARGET_NEAR)),
  /** Below this NEAR balance the agent account is topped up to fundTargetNear. */
  fundFloorNear: nonNegative("AGENT_FLOOR_NEAR", String(DEFAULT_FLOOR_NEAR)),
  /** Set to false to run the agent without the trigger loop (Stage 2 behaviour). */
  triggerLoop: process.env.TRIGGER_LOOP !== "false",
};

/** Must equal ROBINHOOD_SIGNING_PATH in near-agent-contract/src/veilstop.rs. */
export const ROBINHOOD_SIGNING_PATH = "veilstop-robinhood-1";
