import { ShadeClient } from "@neardefi/shade-agent-js";
import { Account, JsonRpcProvider, type KeyPairString } from "near-api-js";
import { JsonRpcProvider as ShadeJsonRpcProvider } from "@near-js/providers";
import { deriveOrderKeyPair, exportPublicKey } from "@veilstop/shared";

import { config } from "./config.ts";
import { CKD_DOMAIN_ID, decryptOrderKey, ephemeralKey, fingerprint, orderKeyPath, type CkdResponse } from "./ckd.ts";
import { Funding } from "./funding.ts";
import { withRetry } from "./retry.ts";
import type { MpcKeySource } from "./mpc-key.ts";
import { withRpcFailover } from "./rpc.ts";

const TGAS_300 = 300_000_000_000_000n;

// An RPC call moves on to the next URL on a rate limit or outage, see rpc.ts.
export const nearProvider = withRpcFailover(config.nearRpcUrls.map((url) => new JsonRpcProvider({ url })));
const shadeProvider = withRpcFailover(
  config.nearRpcUrls.map((url) => new ShadeJsonRpcProvider({ url }, { retries: 3, backoff: 2, wait: 1_000 })),
);

/**
 * Creates the Shade Agent client. Local mode uses a fixed account derived from the sponsor key.
 * numKeys 2 in local mode works around a shade-agent-js 2.2.0 bug: with no additional keys its
 * derivation check compares `[].every()` (true) with the path-derived first key (false) and throws.
 * Fixed upstream on 2026-09-16 but not released to npm yet.
 */
export async function createAgent(): Promise<ShadeClient> {
  return ShadeClient.create({
    networkId: config.nearNetwork,
    agentContractId: config.agentContractId,
    sponsor: { accountId: config.sponsorAccountId, privateKey: config.sponsorPrivateKey },
    // Same RPC as the rest of the agent (the library default is FastNEAR). shade-agent-js 2.2.0 is
    // built on @near-js 2.5.1, whose positional provider API differs from near-api-js 7, so it
    // gets a provider of its own version.
    rpc: shadeProvider,
    ...(config.localMode ? { derivationPath: config.sponsorPrivateKey, numKeys: 2 } : {}),
  });
}

/** Keeps the agent account between AGENT_FLOOR_NEAR and AGENT_FUND_NEAR from the sponsor, see funding.ts. */
export function createFunding(agent: ShadeClient): Funding {
  return new Funding({
    balance: () => agent.balance(),
    fund: (near) => agent.fund(near),
    targetNear: config.fundTargetNear,
    floorNear: config.fundFloorNear,
  });
}

/**
 * Funds the agent account when low and registers it, waiting for the whitelist in local mode.
 * The balance is checked on every attempt, because failed registrations (for example before the
 * measurements are approved) burn gas.
 */
export async function ensureRegistered(agent: ShadeClient, funding: Funding, track?: (attempt: Promise<void>) => void): Promise<void> {
  await withRetry("Registration", () => {
    const attempt = registerOnce(agent, funding);
    track?.(attempt);
    return attempt;
  });
}

/** One registration attempt, as ensureRegistered retries it. Also used for renewals. */
export async function registerOnce(agent: ShadeClient, funding: Pick<Funding, "ensure">): Promise<void> {
  await funding.ensure();
  if ((await agent.isWhitelisted()) === false) {
    throw new Error(`${agent.accountId()} is not whitelisted yet (run npm run whitelist)`);
  }
  if (!(await agent.register())) throw new Error("register returned false");
}

/**
 * unregister_agent removes one map entry, emits one event and sends one transfer receipt (the
 * deposit refund), a few TGas at most, so 10 TGas leave a wide margin. NEAR reserves the attached
 * gas from the agent's balance and sends the unused part back in a refund receipt after the call,
 * while the gas actually burned is paid for good. A small attachment keeps that refund small too.
 */
export const UNREGISTER_GAS = TGAS_300 / 30n;

/** Removes this agent from the agent contract, which refunds its registration deposit. */
export async function unregisterAgent(agent: ShadeClient): Promise<void> {
  await agent.call({ methodName: "unregister_agent", args: {}, gas: UNREGISTER_GAS, deposit: "0" });
}

/**
 * Deletes the agent account with the sponsor as beneficiary, which moves every yoctoNEAR on it,
 * storage reserve included, back to the sponsor. Only on a clean shutdown in the TEE: local mode
 * reuses one account derived from the sponsor key. The key never leaves this process.
 */
export async function deleteAgentAccount(agent: ShadeClient): Promise<void> {
  const [key] = agent.getPrivateKeys({ acknowledgeRisk: true });
  if (!key) throw new Error("no agent key");
  const account = new Account(agent.accountId(), nearProvider, key as KeyPairString);
  await account.deleteAccount(config.sponsorAccountId);
}

/** valid_until_ms of this agent on the agent contract, or undefined when it is not registered. */
export async function agentValidUntil(agent: ShadeClient): Promise<number | undefined> {
  const view = (await agent.view({ methodName: "get_agent", args: { account_id: agent.accountId() } })) as { valid_until_ms?: string | number } | null;
  const until = Number(view?.valid_until_ms);
  return Number.isFinite(until) && until > 0 ? until : undefined;
}

/**
 * The MPC contract's CKD domain key as each configured NEAR RPC answers it, one source per URL with
 * no failover, so the boot check compares every RPC that answers with the pinned key.
 */
export function mpcCkdKeySources(): MpcKeySource[] {
  return config.nearRpcUrls.map((url) => {
    const provider = new JsonRpcProvider({ url });
    return {
      url,
      read: () => provider.callFunction<string>({ contractId: config.mpcContractId, method: "public_key", args: { domain_id: CKD_DOMAIN_ID } }),
    };
  });
}

export interface OrderKey {
  version: number;
  keyPair: CryptoKeyPair;
  publicKey: `0x${string}`;
  fingerprint: string;
}

/** The agent contract's current order key version (audit F-08). */
export async function orderKeyVersion(agent: ShadeClient): Promise<number> {
  const version = Number(await agent.view({ methodName: "get_order_key_version", args: {} }));
  if (!Number.isInteger(version) || version < 1) throw new Error(`agent contract answered order key version ${version}`);
  return version;
}

/** The parts of the Shade Agent client that loadOrderKey uses. */
export type OrderKeyAgent = Pick<ShadeClient, "call">;

/**
 * Gets version `version` of the order key through CKD, derives the HPKE key pair and publishes the
 * public key for that version on the agent contract (set once per version, the same key again is a
 * no-op). The private key stays in memory only. The response is verified against `mpcPublicKey`,
 * the pinned CKD domain key from the measured compose, never against a key an RPC answers, so a
 * forged response throws before anything is published.
 */
export async function loadOrderKey(agent: OrderKeyAgent, version: number, mpcPublicKey: string): Promise<OrderKey> {
  const eph = ephemeralKey();
  const response = (await agent.call({
    methodName: "request_order_key",
    args: { pk1: eph.pk1, pk2: eph.pk2, version },
    gas: TGAS_300,
    deposit: "0",
  })) as CkdResponse;
  const ikm = decryptOrderKey(response, eph, mpcPublicKey, config.agentContractId, orderKeyPath(version));
  const keyPair = await deriveOrderKeyPair(ikm);
  const publicKey = await exportPublicKey(keyPair.publicKey);
  await agent.call({ methodName: "set_order_public_key", args: { public_key: publicKey, version }, gas: TGAS_300 / 10n, deposit: "0" });
  return { version, keyPair, publicKey, fingerprint: fingerprint(ikm) };
}

/**
 * Every order key version up to the contract's current one. Older versions stay loaded so orders
 * sealed before a rotation still open. `refresh` picks up a rotation without a restart.
 */
export class OrderKeyRing {
  readonly #keys = new Map<number, OrderKey>();
  readonly #load: (version: number) => Promise<OrderKey>;
  readonly #version: () => Promise<number>;
  #inflight: Promise<number[]> | undefined;

  constructor(load: (version: number) => Promise<OrderKey>, version: () => Promise<number>) {
    this.#load = load;
    this.#version = version;
  }

  /** Loads every version not loaded yet, oldest first, and returns the versions it added. Calls overlap safely. */
  refresh(): Promise<number[]> {
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #refresh(): Promise<number[]> {
    const current = await this.#version();
    const added: number[] = [];
    for (let v = 1; v <= current; v++) {
      if (this.#keys.has(v)) continue;
      const key = await this.#load(v);
      if (key.version !== v) throw new Error(`loaded order key version ${key.version} for ${v}`);
      this.#keys.set(v, key);
      added.push(v);
    }
    return added;
  }

  /** The private key of `version`, or undefined when that version is not loaded. */
  privateKey(version: number): CryptoKey | undefined {
    return this.#keys.get(version)?.keyPair.privateKey;
  }

  /** The newest loaded version, the one browsers encrypt to once it is published. */
  get current(): OrderKey | undefined {
    let newest: OrderKey | undefined;
    for (const key of this.#keys.values()) if (!newest || key.version > newest.version) newest = key;
    return newest;
  }

  get versions(): number[] {
    return [...this.#keys.keys()].sort((a, b) => a - b);
  }
}
