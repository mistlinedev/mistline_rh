// Read-only NEAR calls from the browser, on the network of the synced deployment (near.network):
// the agent contract's views and the history of measurement approvals. Every RPC URL answers CORS,
// and the call moves on to the next URL on a rate limit or outage.
import { NEAR_NETWORKS, parseNearNetwork } from "@veilstop/shared";

import { deployment, type TeeMeasurements } from "./deployment.ts";
import { checkedOrderKey, checkedOrderKeyVersion } from "./order-key.ts";

const NET = NEAR_NETWORKS[parseNearNetwork(deployment.near.network)];
// FastNEAR first, the order the site always used.
const RPC_URLS = [...NET.rpcUrls.filter((url) => url.includes("fastnear")), ...NET.rpcUrls.filter((url) => !url.includes("fastnear"))];
const ARCHIVAL = NET.archivalRpcUrl;
const NEARBLOCKS = NET.nearblocksApiUrl;

async function rpc<T>(method: string, params: unknown, urls = RPC_URLS): Promise<T> {
  let last: unknown;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`${url} answered HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw Object.assign(new Error(json.error.data ?? json.error.message ?? "NEAR RPC error"), { answer: true });
      return json.result as T;
    } catch (error) {
      if ((error as { answer?: boolean }).answer) throw error;
      last = error;
    }
  }
  throw last;
}

const utf8 = new TextDecoder();
const toBase64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export async function view<T>(method: string, args: object = {}, contractId = deployment.near.agentContractId): Promise<T> {
  const result = await rpc<{ result: number[]; error?: string }>("query", {
    request_type: "call_function",
    finality: "final",
    account_id: contractId,
    method_name: method,
    args_base64: toBase64(JSON.stringify(args)),
  });
  if (result.error) throw new Error(result.error);
  return JSON.parse(utf8.decode(new Uint8Array(result.result))) as T;
}

export interface ContractInfo {
  requires_tee: boolean;
  owner_id: string;
  mpc_contract_id: string;
  attestation_expiration_time_ms: string;
}

export interface AgentView {
  account_id: string;
  measurements: TeeMeasurements;
  ppid: string;
  valid_until_ms: string;
  /** "Valid", or { "Invalid": [reasons] } when the contract would remove the agent on its next call. */
  validity: "Valid" | { Invalid: string[] };
}

export const getContractInfo = () => view<ContractInfo>("get_contract_info");
/** The live order key, checked against the key pinned at sync time. Throws when the two differ. */
export const getOrderPublicKey = async () => checkedOrderKey(await view<string | null>("get_order_public_key"), deployment.tee.orderPublicKey);
/** The current order key version (audit F-08), checked against the version pinned at sync time. */
export const getOrderKeyVersion = async () => checkedOrderKeyVersion(await view<number>("get_order_key_version"), deployment.tee.orderKeyVersion);
export const getApprovedMeasurements = () => view<TeeMeasurements[]>("get_approved_measurements", {});
export const getAgents = () => view<AgentView[]>("get_agents", {});
/** The MPC network's CKD domain key (domain 2), read live from the MPC contract (MAINNET.md M2). */
export const getMpcCkdKey = () => view<string>("public_key", { domain_id: 2 }, deployment.near.mpcContractId);
export const getSignatureBudget = () => view<{ window_start_ms: string; used: number; max: number }>("get_signature_budget");

export interface MeasurementEvent {
  hash: string;
  timeMs: number;
  method: "approve_measurements" | "remove_measurements";
  signer: string;
  composeHash?: string;
  mrtd?: string;
  failed: boolean;
}

/**
 * Approvals and removals of measurements on the agent contract, newest first. The list comes
 * from NearBlocks, the measurements in each call from the transaction itself on an archival RPC,
 * so a wrong indexer can hide a call but not change what it approved.
 */
export async function getMeasurementHistory(limit = 50): Promise<MeasurementEvent[]> {
  const res = await fetch(`${NEARBLOCKS}/account/${deployment.near.agentContractId}/txns?per_page=${limit}`);
  if (!res.ok) throw new Error(`NearBlocks answered HTTP ${res.status}`);
  const { txns = [] } = (await res.json()) as { txns?: any[] };
  const calls = txns.filter((t) => t.actions?.some((a: any) => a.method === "approve_measurements" || a.method === "remove_measurements"));
  return Promise.all(
    calls.map(async (t): Promise<MeasurementEvent> => {
      const method = t.actions.find((a: any) => a.method === "approve_measurements" || a.method === "remove_measurements").method;
      const event: MeasurementEvent = {
        hash: t.transaction_hash,
        timeMs: Number(BigInt(t.block_timestamp) / 1_000_000n),
        method,
        signer: t.predecessor_account_id,
        failed: t.outcomes?.status === false,
      };
      try {
        const tx = await rpc<any>("tx", { tx_hash: t.transaction_hash, sender_account_id: t.predecessor_account_id, wait_until: "NONE" }, [ARCHIVAL]);
        if (tx.status?.Failure) event.failed = true;
        const call = tx.transaction.actions.find((a: any) => a.FunctionCall?.method_name === method)?.FunctionCall;
        const args = JSON.parse(utf8.decode(Uint8Array.from(atob(call.args), (c) => c.charCodeAt(0))));
        event.composeHash = args.measurements?.app_compose_hash_payload;
        event.mrtd = args.measurements?.rtmrs?.mrtd;
      } catch {
        // The row still shows the call, only without its measurements.
      }
      return event;
    }),
  );
}
