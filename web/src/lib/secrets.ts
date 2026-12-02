// Each leg's trigger and salt stay in this browser only. The chain holds the commitment, the
// agent holds the ciphertext, and this record is how the order list shows the owner's own
// triggers. Losing it loses nothing on chain: the order still fills or can be cancelled.
import type { Address, Hex } from "viem";

import { deployment } from "./deployment.ts";

export interface LegSecret {
  commitment: Hex;
  kind: number;
  triggerPrice: string;
  slippageBps: number;
  /** Trailing distance of a trailing stop. Missing in records saved before trailing stops. */
  trailBps?: number;
  salt: Hex;
  savedAt: number;
}

const key = (owner: Address) => `veilstop:legs:v1:${deployment.chainId}:${deployment.escrow.toLowerCase()}:${owner.toLowerCase()}`;

export function loadSecrets(owner: Address): Record<string, LegSecret> {
  try {
    const raw = localStorage.getItem(key(owner));
    return raw ? (JSON.parse(raw) as Record<string, LegSecret>) : {};
  } catch {
    return {};
  }
}

export function saveSecrets(owner: Address, legs: LegSecret[]): void {
  const all = loadSecrets(owner);
  for (const leg of legs) all[leg.commitment.toLowerCase()] = leg;
  localStorage.setItem(key(owner), JSON.stringify(all));
}

/** A JSON backup of this wallet's triggers, for a cleared browser or another device. */
export function exportSecrets(owner: Address): string {
  return JSON.stringify({ chainId: deployment.chainId, escrow: deployment.escrow, owner, legs: loadSecrets(owner) }, null, 2);
}
