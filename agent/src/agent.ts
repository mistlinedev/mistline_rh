import { ShadeClient } from "@neardefi/shade-agent-js";
import { JsonRpcProvider } from "near-api-js";
import { JsonRpcProvider as ShadeJsonRpcProvider } from "@near-js/providers";
import { deriveOrderKeyPair, exportPublicKey } from "@veilstop/shared";

import { config } from "./config.ts";
import { CKD_DOMAIN_ID, decryptOrderKey, ephemeralKey, fingerprint, type CkdResponse } from "./ckd.ts";
import { withRetry } from "./retry.ts";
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

/**
 * Funds the agent account when low and registers it, waiting for the whitelist in local mode.
 * NEAR reserves prepaid gas at a pessimistic gas price, about 0.3 NEAR for a 300 Tgas call
 * (the unused part is refunded), so the agent keeps at least 1 NEAR. The balance is checked on
 * every attempt, because failed registrations (for example before the measurements are approved)
 * burn gas.
 */
export async function ensureRegistered(agent: ShadeClient): Promise<void> {
  await withRetry("Registration", () => registerOnce(agent));
}

/** One registration attempt, as ensureRegistered retries it. Also used for renewals. */
export async function registerOnce(agent: ShadeClient): Promise<void> {
  if ((await agent.balance()) < 1) await agent.fund(1.5);
  if ((await agent.isWhitelisted()) === false) {
    throw new Error(`${agent.accountId()} is not whitelisted yet (run npm run whitelist)`);
  }
  if (!(await agent.register())) throw new Error("register returned false");
}

/** valid_until_ms of this agent on the agent contract, or undefined when it is not registered. */
export async function agentValidUntil(agent: ShadeClient): Promise<number | undefined> {
  const view = (await agent.view({ methodName: "get_agent", args: { account_id: agent.accountId() } })) as { valid_until_ms?: string | number } | null;
  const until = Number(view?.valid_until_ms);
  return Number.isFinite(until) && until > 0 ? until : undefined;
}

/** The MPC network's public key of the CKD domain. */
export async function mpcCkdPublicKey(): Promise<string> {
  const key = await nearProvider.callFunction<string>({
    contractId: config.mpcContractId,
    method: "public_key",
    args: { domain_id: CKD_DOMAIN_ID },
  });
  if (typeof key !== "string") throw new Error("MPC contract returned no CKD public key");
  return key;
}

export interface OrderKey {
  keyPair: CryptoKeyPair;
  publicKey: `0x${string}`;
  fingerprint: string;
}

/**
 * Gets the order key through CKD, derives the HPKE key pair and publishes the public key on the
 * agent contract. The private key stays in memory only.
 */
export async function loadOrderKey(agent: ShadeClient): Promise<OrderKey> {
  const eph = ephemeralKey();
  const response = (await agent.call({
    methodName: "request_order_key",
    args: { pk1: eph.pk1, pk2: eph.pk2 },
    gas: TGAS_300,
    deposit: "0",
  })) as CkdResponse;
  const ikm = decryptOrderKey(response, eph, await mpcCkdPublicKey(), config.agentContractId);
  const keyPair = await deriveOrderKeyPair(ikm);
  const publicKey = await exportPublicKey(keyPair.publicKey);
  await agent.call({ methodName: "set_order_public_key", args: { public_key: publicKey }, gas: TGAS_300 / 10n, deposit: "0" });
  return { keyPair, publicKey, fingerprint: fingerprint(ikm) };
}
