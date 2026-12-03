import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HttpEnvelopeUploader, parseDeployment, robinhoodMainnet, robinhoodTestnet, SupabaseOrderStore, type Deployment, type OrderStore } from "@veilstop/shared";
import { FileOrderStore } from "@veilstop/shared/file-store";

const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) dotenv.config({ path: envFile, quiet: true });

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

/** Testnet only. Mainnet stays read only until it is approved. */
export const testnetRpc = process.env.ROBINHOOD_TESTNET_RPC ?? robinhoodTestnet.rpcUrls.default.http[0];
export const publicClient = createPublicClient({ chain: robinhoodTestnet, transport: http(testnetRpc) });
export const mainnetClient = createPublicClient({
  chain: robinhoodMainnet,
  transport: http(process.env.ROBINHOOD_MAINNET_RPC ?? robinhoodMainnet.rpcUrls.default.http[0]),
});

export function deployerWallet() {
  const account = privateKeyToAccount(required("DEPLOYER_PRIVATE_KEY") as Hex);
  return createWalletClient({ account, chain: robinhoodTestnet, transport: http(testnetRpc) });
}

export const deploymentPath = fileURLToPath(new URL("../../deployments/robinhood-testnet.json", import.meta.url));

export async function readDeploymentDraft(): Promise<Record<string, any>> {
  if (!existsSync(deploymentPath)) return {};
  return JSON.parse(await readFile(deploymentPath, "utf8"));
}

export async function writeDeploymentDraft(draft: Record<string, any>): Promise<void> {
  await mkdir(dirname(deploymentPath), { recursive: true });
  await writeFile(deploymentPath, `${JSON.stringify(draft, null, 2)}\n`, "utf8");
}

export async function loadDeployment(): Promise<Deployment> {
  return parseDeployment(await readDeploymentDraft());
}

/**
 * Where `npm run order` uploads: the site's /api/envelopes Function when ENVELOPE_UPLOAD_URL is set
 * (the only path once the anon insert is locked, audit F-12), Supabase directly with the anon key
 * before that, otherwise the shared local file the agent also reads.
 */
export function orderStore(): { store: OrderStore; label: string } {
  const endpoint = process.env.ENVELOPE_UPLOAD_URL;
  if (endpoint) return { store: new HttpEnvelopeUploader({ endpoint, origin: new URL(endpoint).origin }), label: `upload ${new URL(endpoint).host}` };
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (url && key) return { store: new SupabaseOrderStore({ url, key }), label: "Supabase" };
  const path = fileURLToPath(new URL(process.env.ORDER_STORE_FILE ?? "../.local/orders.jsonl", new URL("../", import.meta.url)));
  return { store: new FileOrderStore(path), label: `file ${path}` };
}

/** A no-argument view on the NEAR agent contract. */
async function agentContractView(method: string): Promise<unknown> {
  const res = await fetch(process.env.NEAR_RPC_URL ?? "https://archival-rpc.testnet.fastnear.com", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "veilstop",
      method: "query",
      params: {
        request_type: "call_function",
        finality: "final",
        account_id: required("AGENT_CONTRACT_ID"),
        method_name: method,
        args_base64: Buffer.from("{}").toString("base64"),
      },
    }),
  });
  const body = (await res.json()) as { result?: { result: number[] }; error?: unknown };
  if (!body.result) throw new Error(`NEAR view failed: ${JSON.stringify(body.error)}`);
  return JSON.parse(Buffer.from(body.result.result).toString("utf8"));
}

/**
 * The agent's current order key version and its published public key (audit F-08). Throws when the
 * current version has no key yet, which is the window right after a rotation.
 */
export async function agentOrderPublicKey(): Promise<{ publicKey: Hex; version: number }> {
  const [version, value] = await Promise.all([agentContractView("get_order_key_version"), agentContractView("get_order_public_key")]);
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw new Error(`agent contract answered order key version ${JSON.stringify(version)}`);
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error(`agent has not published order key v${version} yet`);
  return { publicKey: value as Hex, version };
}

export function agentEvmAddress(): Address {
  return required("AGENT_EVM_ADDRESS") as Address;
}
