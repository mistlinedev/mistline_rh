import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { bytesToHex, encodeAbiParameters, hexToBytes, type Hex } from "viem";

import { computeCommitment, validateParams, validateSalt, type CommitmentContext, type OrderParams } from "./order.ts";

/**
 * HPKE (RFC 9180) base mode with X25519, HKDF-SHA256 and ChaCha20-Poly1305.
 * All three are pure JavaScript implementations, so browsers without WebCrypto X25519 work too.
 */
export const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Chacha20Poly1305(),
});

export const ENVELOPE_VERSION = 1;
/** Highest order key version an envelope may name. Matches MAX_ORDER_KEY_VERSIONS in the agent contract. */
export const MAX_ORDER_KEY_VERSION = 64;
export const SUITE_ID = "DHKEM(X25519,HKDF-SHA256)/HKDF-SHA256/ChaCha20Poly1305";
const INFO = new TextEncoder().encode("veilstop-order-v1");

/** What Supabase stores. No field reveals the trigger. */
export interface OrderEnvelope {
  v: typeof ENVELOPE_VERSION;
  suite: typeof SUITE_ID;
  /** HPKE encapsulated key. */
  enc: Hex;
  /** Ciphertext of the order payload. */
  ct: Hex;
  /**
   * Order key version the payload is sealed to (audit F-08). Missing in envelopes sealed before
   * key versions, read as 1. Not authenticated: a wrong value only makes decryption fail.
   */
  kv?: number;
}

/** The order key version an envelope is sealed to. Throws on a value outside 1 to MAX_ORDER_KEY_VERSION. */
export function envelopeKeyVersion(envelope: Partial<OrderEnvelope>): number {
  const kv = envelope.kv ?? 1;
  if (!Number.isInteger(kv) || kv < 1 || kv > MAX_ORDER_KEY_VERSION) throw new Error("bad order key version");
  return kv;
}

interface Payload {
  v: 1;
  kind: number;
  triggerPrice: string;
  slippageBps: number;
  /** Missing in payloads written before trailing stops, read as 0. */
  trailBps?: number;
  salt: Hex;
}

/**
 * Associated data that binds a ciphertext to one escrow order: chain, escrow, owner and commitment.
 * A ciphertext moved to another order fails to decrypt.
 */
export function associatedData(ctx: CommitmentContext, commitment: Hex): Uint8Array {
  return hexToBytes(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }],
      [BigInt(ctx.chainId), ctx.escrow, ctx.owner, commitment],
    ),
  );
}

/** Imports the agent's 32-byte X25519 public key. */
export async function importPublicKey(publicKey: Hex): Promise<CryptoKey> {
  return suite.kem.deserializePublicKey(hexToBytes(publicKey));
}

/** Exports a public key as 32 bytes of hex. */
export async function exportPublicKey(key: CryptoKey): Promise<Hex> {
  return bytesToHex(new Uint8Array(await suite.kem.serializePublicKey(key)));
}

/**
 * Deterministic key pair from secret input keying material (RFC 9180 DeriveKeyPair).
 * The agent feeds it the secret it derives from NEAR MPC confidential key derivation, so every
 * approved agent build ends up with the same order key.
 */
export async function deriveOrderKeyPair(ikm: Uint8Array): Promise<CryptoKeyPair> {
  if (ikm.length < 32) throw new Error("ikm must be at least 32 bytes");
  return suite.kem.deriveKeyPair(ikm);
}

/** Encrypts one order leg to version `keyVersion` of the agent's order key. Runs in the browser. */
export async function sealOrder(
  recipientPublicKey: CryptoKey,
  ctx: CommitmentContext,
  params: OrderParams,
  salt: Hex,
  keyVersion = 1,
): Promise<{ commitment: Hex; envelope: OrderEnvelope }> {
  envelopeKeyVersion({ kv: keyVersion });
  const commitment = computeCommitment(ctx, params, salt);
  const payload: Payload = {
    v: 1,
    kind: params.kind,
    triggerPrice: params.triggerPrice.toString(),
    slippageBps: params.slippageBps,
    trailBps: params.trailBps,
    salt,
  };
  const sealed = await suite.seal(
    { recipientPublicKey, info: INFO },
    new TextEncoder().encode(JSON.stringify(payload)),
    associatedData(ctx, commitment),
  );
  return {
    commitment,
    envelope: {
      v: ENVELOPE_VERSION,
      suite: SUITE_ID,
      enc: bytesToHex(new Uint8Array(sealed.enc)),
      ct: bytesToHex(new Uint8Array(sealed.ct)),
      kv: keyVersion,
    },
  };
}

/**
 * Decrypts an envelope inside the agent and returns the leg only if it hashes to `commitment`.
 * Throws on a wrong key, a ciphertext from another order, a tampered payload, or params that
 * do not match the onchain commitment. Never log the result.
 */
export async function openOrder(
  recipientKey: CryptoKey,
  ctx: CommitmentContext,
  commitment: Hex,
  envelope: OrderEnvelope,
): Promise<{ params: OrderParams; salt: Hex }> {
  if (envelope.v !== ENVELOPE_VERSION || envelope.suite !== SUITE_ID) throw new Error("unsupported envelope");
  const plaintext = await suite.open(
    { recipientKey, enc: hexToBytes(envelope.enc), info: INFO },
    hexToBytes(envelope.ct),
    associatedData(ctx, commitment),
  );
  const payload = JSON.parse(new TextDecoder().decode(plaintext)) as Payload;
  if (payload.v !== 1 || typeof payload.triggerPrice !== "string" || !/^[0-9]+$/.test(payload.triggerPrice)) {
    throw new Error("malformed order payload");
  }
  const params: OrderParams = {
    kind: payload.kind as OrderParams["kind"],
    triggerPrice: BigInt(payload.triggerPrice),
    slippageBps: payload.slippageBps,
    trailBps: payload.trailBps ?? 0,
  };
  validateParams(params);
  validateSalt(payload.salt);
  if (computeCommitment(ctx, params, payload.salt) !== commitment) throw new Error("payload does not match commitment");
  return { params, salt: payload.salt };
}
