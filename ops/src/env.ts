import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseDeployment, robinhoodMainnet, robinhoodTestnet, SupabaseOrderStore, type Deployment, type OrderStore } from "@veilstop/shared";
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

/** Supabase when configured, otherwise the shared local file the agent also reads. */
export function orderStore(): { store: OrderStore; label: string } {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (url && key) return { store: new SupabaseOrderStore({ url, key }), label: "Supabase" };
  const path = fileURLToPath(new URL(process.env.ORDER_STORE_FILE ?? "../.local/orders.jsonl", new URL("../", import.meta.url)));
  return { store: new FileOrderStore(path), label: `file ${path}` };
}

/** Reads the agent's published order public key from the NEAR agent contract. */
export async function agentOrderPublicKey(): Promise<Hex> {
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
        method_name: "get_order_public_key",
        args_base64: Buffer.from("{}").toString("base64"),
      },
    }),
  });
  const body = (await res.json()) as { result?: { result: number[] }; error?: unknown };
  if (!body.result) throw new Error(`NEAR view failed: ${JSON.stringify(body.error)}`);
  const value = JSON.parse(Buffer.from(body.result.result).toString("utf8")) as string | null;
  if (!value || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error("agent has not published an order key yet");
  return value as Hex;
}

export function agentEvmAddress(): Address {
  return required("AGENT_EVM_ADDRESS") as Address;
}
