// Pinned public key of the NEAR MPC network's CKD domain (MAINNET.md M2).
//
// The agent checks every CKD response with a pairing against the MPC domain public key. If that key
// came from a NEAR RPC, a lying RPC could answer request_order_key with a response it made itself
// together with a matching fake domain key, the pairing would pass, and the agent would derive and
// publish an order key the RPC operator knows. So the key is pinned in the measured compose
// (MPC_CKD_PUBLIC_KEY, part of the approved compose hash) and the RPC answer is only compared to it:
// a forged response cannot pass the pairing against the real key, because that needs the MPC
// network's secret share. The boot check below refuses to start when any RPC answers another key,
// which is how a stale pin (the MPC network moved the domain to a new key) shows up.
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";

import { decodeNearKey } from "./ckd.ts";

const G2_PREFIX = "bls12381g2";

/**
 * CKD domain (id 2) public keys read with the view `public_key({"domain_id": 2})`, cross-checked on
 * two RPCs per network. Testnet read 2026-12-02 at block 280308051 (rpc.testnet.near.org, FastNEAR
 * and FastNEAR archival agree). Mainnet read 2026-12-02 at block 227224294 (rpc.mainnet.near.org),
 * kept for the mainnet compose. Domain 2 is ConfidentialKeyDerivation on both (view `state`).
 */
export const KNOWN_MPC_CKD_KEYS: Readonly<Record<string, string>> = {
  "v1.signer-prod.testnet":
    "bls12381g2:xeYho48G2Sr9oJz4gw9sLGZGspeeKpHZvMDAwWvoNTRnVMFJH96GxX98TT2MRhTtsot1wcGR1Ti2Xh8PCsbYJ2enbLNdJXDvTYSK8aTE3nJ5NZXU7Kt1F6mFtReWs5pR4kj",
  "v1.signer":
    "bls12381g2:24mhN4RnB2CbiUkAfukyh4s1CT6dUNd9Pc8kRnL4LvAP3tcxhUupbphmfbmwHSi66aFCiZkMgiH2KqXWJLD7JUeAFhoLS3WQbzWcpUzhERLqxyocwT9Xrd4WNvEuKavxmXdR",
};

/** Thrown when the pin is missing or malformed, or an RPC answers another key. Never retried. */
export class MpcKeyPinError extends Error {
  override name = "MpcKeyPinError";
}

/** Checks that `value` is a NEAR encoded compressed BLS12-381 G2 point and returns it unchanged. */
export function parseMpcCkdKey(value: string): string {
  let bytes: Uint8Array;
  try {
    bytes = decodeNearKey(value, G2_PREFIX);
  } catch {
    throw new MpcKeyPinError(`MPC CKD key ${JSON.stringify(value.slice(0, 40))} is not a ${G2_PREFIX} key`);
  }
  if (bytes.length !== 96) throw new MpcKeyPinError(`MPC CKD key decodes to ${bytes.length} bytes, expected 96`);
  try {
    bls.G2.Point.fromBytes(bytes).assertValidity();
  } catch {
    throw new MpcKeyPinError("MPC CKD key is not a valid G2 point");
  }
  return value;
}

/**
 * The CKD domain key the agent verifies against. A TEE agent must have MPC_CKD_PUBLIC_KEY in its
 * compose and refuses to start without it. Local mode may fall back to the key known for its MPC
 * contract, since a local agent is not attested anyway.
 */
export function resolvePinnedMpcCkdKey(opts: { pinned: string | undefined; mpcContractId: string; localMode: boolean }): string {
  const pinned = opts.pinned?.trim();
  if (pinned) return parseMpcCkdKey(pinned);
  if (!opts.localMode) throw new MpcKeyPinError("MPC_CKD_PUBLIC_KEY is not set: a TEE agent refuses to start without the pinned MPC CKD domain key");
  const known = KNOWN_MPC_CKD_KEYS[opts.mpcContractId];
  if (!known) throw new MpcKeyPinError(`no MPC_CKD_PUBLIC_KEY and no known CKD key for ${opts.mpcContractId}`);
  return known;
}

/** How long one RPC may take to answer the key. A hanging RPC counts as a failed source. */
export const SOURCE_TIMEOUT_MS = 15_000;

function withTimeout<T>(run: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

/** One RPC's read of the MPC contract's CKD domain key. */
export interface MpcKeySource {
  url: string;
  read: () => Promise<unknown>;
}

/**
 * Reads the CKD domain key from every source and compares each answer with the pin. Any answer that
 * differs throws MpcKeyPinError (refuse to start). When no source answers it throws a plain Error,
 * which the caller retries, so an RPC outage only delays the boot. Returns how many sources agreed.
 */
export async function checkMpcCkdKey(pinned: string, sources: MpcKeySource[], timeoutMs = SOURCE_TIMEOUT_MS): Promise<number> {
  if (sources.length === 0) throw new MpcKeyPinError("no NEAR RPC to check the MPC CKD key against");
  let agreed = 0;
  const failures: string[] = [];
  for (const source of sources) {
    let answer: unknown;
    try {
      answer = await withTimeout(source.read(), timeoutMs, `no answer within ${Math.round(timeoutMs / 1000)} s`);
    } catch (error) {
      failures.push(`${source.url}: ${error instanceof Error ? error.message.slice(0, 120) : "read failed"}`);
      continue;
    }
    if (answer !== pinned) {
      throw new MpcKeyPinError(`${source.url} answers MPC CKD key ${JSON.stringify(answer)}, the compose pins ${pinned}. Refusing to start`);
    }
    agreed++;
  }
  if (agreed === 0) throw new Error(`no NEAR RPC answered the MPC CKD key: ${failures.join(", ")}`);
  return agreed;
}
