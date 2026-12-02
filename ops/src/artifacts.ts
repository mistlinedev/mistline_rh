import { readFileSync } from "node:fs";
import type { Abi, Hex } from "viem";

/** Reads ABI and creation bytecode from a Foundry artifact in contracts/out. Run forge build first. */
export function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(new URL(`../../contracts/out/${file}/${name}.json`, import.meta.url), "utf8"));
  return { abi: json.abi as Abi, bytecode: json.bytecode.object as Hex };
}
