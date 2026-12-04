// The NEAR network the agent contract lives on, and every endpoint and account that differs between
// testnet and mainnet. No imports: ops copies this file to the VPS next to the agent watch, which
// runs without npm install (ops/systemd/README.md).

export type NearNetwork = "testnet" | "mainnet";

export interface NearNetworkConfig {
  network: NearNetwork;
  /** Public RPCs in failover order. The TEE compose joins them with commas, so the order is measured. */
  rpcUrls: readonly string[];
  /** Archival RPC, for transactions older than a few epochs. */
  archivalRpcUrl: string;
  /** NEAR MPC Chain Signatures contract (also the CKD contract). */
  mpcContractId: string;
  /** Directory name under ~/.near-credentials. */
  credentialsDir: string;
  /** Suffix of named accounts created under the network's registrar. */
  accountSuffix: string;
  /** Faucet account creation. Testnet only: mainnet accounts must be created and funded by hand. */
  helperUrl?: string;
  nearblocksUrl: string;
  nearblocksApiUrl: string;
}

export const NEAR_NETWORKS: Readonly<Record<NearNetwork, NearNetworkConfig>> = {
  testnet: {
    network: "testnet",
    rpcUrls: ["https://rpc.testnet.near.org", "https://rpc.testnet.fastnear.com", "https://archival-rpc.testnet.fastnear.com"],
    archivalRpcUrl: "https://archival-rpc.testnet.fastnear.com",
    mpcContractId: "v1.signer-prod.testnet",
    credentialsDir: "testnet",
    accountSuffix: ".testnet",
    helperUrl: "https://helper.testnet.near.org/account",
    nearblocksUrl: "https://testnet.nearblocks.io",
    nearblocksApiUrl: "https://api-testnet.nearblocks.io/v1",
  },
  mainnet: {
    network: "mainnet",
    rpcUrls: ["https://rpc.mainnet.near.org", "https://rpc.mainnet.fastnear.com", "https://archival-rpc.mainnet.fastnear.com"],
    archivalRpcUrl: "https://archival-rpc.mainnet.fastnear.com",
    mpcContractId: "v1.signer",
    credentialsDir: "mainnet",
    accountSuffix: ".near",
    helperUrl: undefined,
    nearblocksUrl: "https://nearblocks.io",
    nearblocksApiUrl: "https://api.nearblocks.io/v1",
  },
};

/** "testnet" or "mainnet", anything else throws (no aliases, so a typo never picks a network). */
export function parseNearNetwork(value: unknown): NearNetwork {
  if (value === "testnet" || value === "mainnet") return value;
  throw new Error(`unknown NEAR network ${JSON.stringify(value)}, expected "testnet" or "mainnet"`);
}

/** Robinhood Chain mainnet, the same id as robinhoodMainnet in chains.ts (not imported, see above). */
const ROBINHOOD_MAINNET_CHAIN_ID = 4663;

/**
 * The NEAR network of a deployment file: its agentTee.network, or `envNetwork` (NEAR_NETWORK) when
 * the file has none. Both set and different throws. Neither set means testnet, the network every
 * deployment used before the field existed, except for a Robinhood Chain mainnet deployment, which
 * must name its NEAR network so it never falls back to testnet accounts and keys.
 */
export function deploymentNearNetwork(deployment: unknown, envNetwork?: string): NearNetwork {
  const d = (deployment ?? {}) as { chainId?: unknown; agentTee?: { network?: unknown } };
  const raw = d.agentTee?.network;
  const fromFile = raw === undefined ? undefined : parseNearNetwork(raw);
  const fromEnv = envNetwork?.trim() ? parseNearNetwork(envNetwork.trim()) : undefined;
  if (fromFile && fromEnv && fromFile !== fromEnv) {
    throw new Error(`NEAR_NETWORK is ${fromEnv} but the deployment file's agentTee.network is ${fromFile}`);
  }
  const network = fromFile ?? fromEnv;
  if (network) return network;
  if (d.chainId === ROBINHOOD_MAINNET_CHAIN_ID) {
    throw new Error("a Robinhood Chain mainnet deployment needs agentTee.network or NEAR_NETWORK, refusing to default to NEAR testnet");
  }
  return "testnet";
}

export interface NearSettings {
  network: NearNetwork;
  rpcUrls: string[];
  mpcContractId: string;
}

/**
 * Network, RPCs and MPC contract for a deployment file, with the env overrides the agent has always
 * taken: NEAR_RPC_URL (comma separated, replaces the defaults) and MPC_CONTRACT_ID, which must not
 * name the other network's contract.
 */
export function nearSettings(deployment: unknown, env: { NEAR_NETWORK?: string; NEAR_RPC_URL?: string; MPC_CONTRACT_ID?: string }): NearSettings {
  const network = deploymentNearNetwork(deployment, env.NEAR_NETWORK);
  const net = NEAR_NETWORKS[network];
  const rpcUrls = env.NEAR_RPC_URL ? env.NEAR_RPC_URL.split(",").map((url) => url.trim()).filter(Boolean) : [...net.rpcUrls];
  if (rpcUrls.length === 0) throw new Error("NEAR_RPC_URL names no RPC");
  // A NEAR_RPC_URL left in .env for the other network would send every read and transaction there
  // (an agent/.env testnet RPC once made a mainnet run see the mainnet sponsor as missing). This text
  // check on the host name is only an early hint: assertNearRpcNetwork asks each RPC its chain id.
  for (const url of rpcUrls) {
    const other = otherNetworkInHost(url, network);
    if (other) throw new Error(`NEAR_RPC_URL ${rpcHost(url)} looks like a ${other} RPC, the NEAR network is ${network}`);
  }
  const mpcContractId = checkAccountNetwork(network, env.MPC_CONTRACT_ID || net.mpcContractId, "MPC_CONTRACT_ID");
  return { network, rpcUrls, mpcContractId };
}

/** The network an account id visibly belongs to, undefined for ids that do not say (implicit ones). */
export function accountNearNetwork(accountId: string): NearNetwork | undefined {
  if (accountId === "testnet" || accountId.endsWith(NEAR_NETWORKS.testnet.accountSuffix)) return "testnet";
  // v1.signer is a mainnet top-level account's subaccount, so it carries no suffix.
  if (accountId === "near" || accountId.endsWith(NEAR_NETWORKS.mainnet.accountSuffix) || accountId === NEAR_NETWORKS.mainnet.mpcContractId) return "mainnet";
  return undefined;
}

/** Throws when `accountId` belongs to the other network, e.g. an MPC_CONTRACT_ID of testnet on mainnet. */
export function checkAccountNetwork(network: NearNetwork, accountId: string, label: string): string {
  const owner = accountNearNetwork(accountId);
  if (owner && owner !== network) throw new Error(`${label} ${accountId} is a ${owner} account, the NEAR network is ${network}`);
  return accountId;
}

/** Host of an RPC URL for messages, never its path, query or credentials (provider keys live there). */
export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "<unparsable url>";
  }
}

/** The other network when the URL's host name spells it ("rpc.testnet.near.org"), else undefined. */
export function otherNetworkInHost(url: string, network: NearNetwork): NearNetwork | undefined {
  const other: NearNetwork = network === "mainnet" ? "testnet" : "mainnet";
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  // Words split on anything that is not a letter or digit, so "near_testnet" and "testnet2" count too.
  return host.toLowerCase().split(/[^a-z0-9]+/).some((w) => w === other || w.replace(/\d+$/, "") === other) ? other : undefined;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Asks every RPC for its chain id (the NEAR `status` method answers "mainnet" or "testnet") and
 * returns the hosts that serve another network and the hosts that did not answer.
 */
export async function nearRpcNetworkCheck(urls: readonly string[], network: NearNetwork, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 10_000): Promise<{ wrong: string[]; unreachable: string[] }> {
  const wrong: string[] = [];
  const unreachable: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "chain", method: "status", params: [] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const chainId = ((await res.json()) as { result?: { chain_id?: unknown } }).result?.chain_id;
      if (typeof chainId !== "string") throw new Error("no chain_id");
      if (chainId !== network) wrong.push(`${rpcHost(url)} serves ${chainId}`);
    } catch {
      unreachable.push(rpcHost(url));
    }
  }
  return { wrong, unreachable };
}

/**
 * Throws unless every RPC that answers serves `network` and at least one answers. Run it before the
 * first read or transaction of a script that takes NEAR_RPC_URL from the environment (audit F11-01).
 */
export async function assertNearRpcNetwork(urls: readonly string[], network: NearNetwork, fetchImpl?: FetchLike): Promise<void> {
  const { wrong, unreachable } = await nearRpcNetworkCheck(urls, network, fetchImpl);
  if (wrong.length > 0) throw new Error(`NEAR RPC on the wrong network (expected ${network}): ${wrong.join(", ")}`);
  if (unreachable.length === urls.length) throw new Error(`no NEAR RPC answered its chain id: ${unreachable.join(", ")}`);
}
