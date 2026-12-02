import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";

import { parseEnvelopeRow, type EnvelopeRow, type OrderStore } from "./store.ts";

/**
 * Development store: one JSON row per line in a local file. Stands in for Supabase until the
 * project exists. Node only, so it has its own entry point and stays out of browser bundles.
 */
export class FileOrderStore implements OrderStore {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async put(row: EnvelopeRow): Promise<void> {
    const clean = parseEnvelopeRow(row);
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(clean)}\n`, "utf8");
  }

  async byCommitments(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const wanted = new Set(commitments.map((c) => c.toLowerCase()));
    const rows: EnvelopeRow[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = parseEnvelopeRow(JSON.parse(line));
        if (row.chainId === chainId && row.escrow.toLowerCase() === escrow.toLowerCase() && wanted.has(row.commitment)) {
          rows.push(row);
        }
      } catch {
        // Skip malformed lines like the Supabase store skips junk rows.
      }
    }
    return rows;
  }

  /** The file has no row limit, so one read serves any number of commitments. */
  async byCommitmentsBatch(chainId: number, escrow: Address, commitments: readonly Hex[]): Promise<EnvelopeRow[]> {
    return this.byCommitments(chainId, escrow, commitments);
  }
}
