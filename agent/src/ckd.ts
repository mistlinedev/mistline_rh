// Client side of NEAR MPC confidential key derivation (CKD), ported from near/mpc
// crates/ckd-example-cli/src/ckd.rs. The agent contract asks the MPC network for the secret of
// (agent contract account, ORDER_KEY_PATH), encrypted to an ephemeral key that only lives in this
// process. The secret is the same for every approved agent build, so orders survive reboots.
import { bls12_381 as bls } from "@noble/curves/bls12-381.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import bs58 from "bs58";

/** Must equal order_key_path in near-agent-contract/src/veilstop.rs. */
export function orderKeyPath(version: number): string {
  if (!Number.isInteger(version) || version < 1) throw new Error(`bad order key version ${version}`);
  return `veilstop/order-key/v${version}`;
}
/** Version 1, the path every key before rotation existed used. */
export const ORDER_KEY_PATH = orderKeyPath(1);
/** HKDF info for the order key. Another purpose must use another info string. */
export const ORDER_KEY_INFO = "veilstop-order-key-v1";
export const CKD_DOMAIN_ID = 2;

const DST = "NEAR BLS12381G1_XMD:SHA-256_SSWU_RO_";
const HKDF_SALT = new TextEncoder().encode("near-mpc-ckd-hkdf-v1");
const APP_ID_PREFIX = "near-mpc v0.1.0 app_id derivation:";
const G1_PREFIX = "bls12381g1";
const G2_PREFIX = "bls12381g2";

export interface CkdResponse {
  big_y: string;
  big_c: string;
}

export interface EphemeralKey {
  scalar: bigint;
  pk1: string;
  pk2: string;
}

export function encodeNearKey(bytes: Uint8Array, prefix: string): string {
  return `${prefix}:${bs58.encode(bytes)}`;
}

export function decodeNearKey(value: string, prefix: string): Uint8Array {
  if (!value.startsWith(`${prefix}:`)) throw new Error(`expected a ${prefix} key`);
  return bs58.decode(value.slice(prefix.length + 1));
}

/** app_id = SHA3-256(prefix + caller + "," + path). The caller is the account that called the MPC contract. */
export function appId(caller: string, path: string): Uint8Array {
  return sha3_256(new TextEncoder().encode(`${APP_ID_PREFIX}${caller},${path}`));
}

/** Fresh ephemeral key in the publicly verifiable form (pk1 = a·G1, pk2 = a·G2). */
export function ephemeralKey(): EphemeralKey {
  const raw = bls.utils.randomSecretKey();
  const scalar = BigInt(`0x${Buffer.from(raw).toString("hex")}`) % bls.fields.Fr.ORDER;
  if (scalar === 0n) return ephemeralKey();
  return {
    scalar,
    pk1: encodeNearKey(bls.G1.Point.BASE.multiply(scalar).toBytes(true), G1_PREFIX),
    pk2: encodeNearKey(bls.G2.Point.BASE.multiply(scalar).toBytes(true), G2_PREFIX),
  };
}

/**
 * Decrypts the MPC response, checks it against the MPC domain key with a pairing, and returns the
 * 32-byte order key material. Throws if the response does not verify.
 */
export function decryptOrderKey(
  response: CkdResponse,
  eph: EphemeralKey,
  mpcPublicKey: string,
  caller: string,
  path: string = ORDER_KEY_PATH,
): Uint8Array {
  const Y = bls.G1.Point.fromBytes(decodeNearKey(response.big_y, G1_PREFIX));
  const C = bls.G1.Point.fromBytes(decodeNearKey(response.big_c, G1_PREFIX));
  const mpcPk = bls.G2.Point.fromBytes(decodeNearKey(mpcPublicKey, G2_PREFIX));
  const secret = C.subtract(Y.multiply(eph.scalar));
  if (secret.equals(bls.G1.Point.ZERO)) throw new Error("CKD secret is the identity point");

  const H = bls.G1.hashToCurve(new Uint8Array([...mpcPk.toBytes(true), ...appId(caller, path)]), { DST });
  const verified = bls.fields.Fp12.eql(bls.pairing(H, mpcPk), bls.pairing(secret, bls.G2.Point.BASE));
  if (!verified) throw new Error("CKD response failed verification");

  return hkdf(sha256, secret.toBytes(true), HKDF_SALT, new TextEncoder().encode(ORDER_KEY_INFO), 32);
}

/** Short non-secret fingerprint of key material, safe to log. */
export function fingerprint(key: Uint8Array): string {
  return Buffer.from(sha256(key)).toString("hex").slice(0, 16);
}
