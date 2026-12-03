// The order public key is set once on the NEAR agent contract, so `npm run sync` pins it in the
// generated deployment (audit F-10). The browser still reads it live and refuses to seal when the
// two differ: an order sealed to a key the agent does not hold never fills and still looks open.
// Kept apart from near.ts so the check runs in plain Node tests.

export const ORDER_KEY_MISMATCH =
  "The order key from the NEAR RPC does not match the key pinned in this site, so the order was not sealed and nothing left your wallet. Try again later, and check /verify if it keeps happening.";

/**
 * The key to seal to. Without a pinned key this is the live answer as before (null when the
 * contract has none yet). With a pinned key the live answer must be the same key, or this throws.
 */
export function checkedOrderKey(live: string | null, pinned: string | undefined): string | null {
  if (!pinned) return live;
  if (typeof live !== "string" || live.toLowerCase() !== pinned.toLowerCase()) throw new Error(ORDER_KEY_MISMATCH);
  return pinned;
}

/**
 * The order key version to seal to (audit F-08). The live version must equal the version pinned at
 * sync time: after a rotation the site seals to nothing until it is synced and deployed again with
 * the new key, so a browser never seals to a key the pin does not cover.
 */
export function checkedOrderKeyVersion(live: unknown, pinned: number | undefined): number {
  if (typeof live !== "number" || !Number.isInteger(live) || live < 1) throw new Error(ORDER_KEY_MISMATCH);
  if (pinned !== undefined && live !== pinned) throw new Error(ORDER_KEY_MISMATCH);
  return live;
}
