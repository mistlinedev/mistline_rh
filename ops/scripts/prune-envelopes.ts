// Deletes envelope rows whose commitment is in no order on the escrow once they are older than the
// grace period (audit F-12). Runs on the VPS from a systemd timer (ops/systemd/README.md). Logs one
// JSON line with counts only. With --foreign, every other escrow on the chain that has rows is read
// on chain the same way (code, nextOrderId, getOrder), the line lists each one with its decision,
// and an escrow with code whose orders cannot be read stops the run. --dry deletes nothing.
//
//   npm run prune-envelopes -- [--dry] [--foreign] [--force] [--max-delete <n>]
//
// Env (from the systemd EnvironmentFile on the VPS, or exported in the shell):
// SUPABASE_URL, SUPABASE_ANON_KEY, ENVELOPE_PRUNE_TOKEN (the prune token, not the edge token),
// DEPLOYMENT_FILE (default deployments/robinhood-testnet.json), optional RPC_URL and
// MIN_AGE_HOURS (default 24, at least 1, the database enforces the floor as well).
// Needs viem only, like the other VPS scripts, so the VPS copy runs without the monorepo.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, getAddress, http, type Address, type Hex } from "viem";

import { deploymentEscrows, escrowReadAbi, PUBLIC_RPCS, pruneEnvelopes, supabasePruneDb, type ForeignEscrowSource, type OrderSource } from "../src/envelope-prune.ts";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const maxIdx = args.indexOf("--max-delete");
const maxDelete = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 500;
if (!Number.isInteger(maxDelete) || maxDelete < 0) throw new Error("--max-delete takes a whole number");

const deploymentFile = resolve(process.env.DEPLOYMENT_FILE ?? fileURLToPath(new URL("../../deployments/robinhood-testnet.json", import.meta.url)));
const draft = JSON.parse(readFileSync(deploymentFile, "utf8")) as Record<string, unknown>;
const chainId = Number(draft.chainId);
const escrow = getAddress(String(draft.escrow));
const multicall3 = getAddress(String(draft.multicall3));
const rpcUrl = process.env.RPC_URL || PUBLIC_RPCS[chainId];
if (!rpcUrl) throw new Error(`unknown chain ${chainId} in ${deploymentFile}, set RPC_URL`);
const client = createPublicClient({ transport: http(rpcUrl, { timeout: 30_000 }) });

async function commitmentsOf(address: Address, ids: bigint[]): Promise<Array<[Hex, Hex]>> {
  const out: Array<[Hex, Hex]> = [];
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await client.multicall({
      multicallAddress: multicall3 as Address,
      allowFailure: false,
      contracts: ids.slice(i, i + 200).map((id) => ({ address, abi: escrowReadAbi, functionName: "getOrder" as const, args: [id] as const })),
    });
    for (const o of rows as unknown as Array<{ commitmentA: Hex; commitmentB: Hex }>) out.push([o.commitmentA, o.commitmentB]);
  }
  return out;
}

const orders: OrderSource = {
  chainId: () => client.getChainId(),
  nextOrderId: () => client.readContract({ address: escrow, abi: escrowReadAbi, functionName: "nextOrderId" }),
  commitments: (ids) => commitmentsOf(escrow, ids),
};

const foreignOrders = (other: string): ForeignEscrowSource => {
  const address = getAddress(other);
  return {
    hasCode: async () => ((await client.getCode({ address })) ?? "0x") !== "0x",
    nextOrderId: () => client.readContract({ address, abi: escrowReadAbi, functionName: "nextOrderId" }),
    commitments: (ids) => commitmentsOf(address, ids),
  };
};

const minAgeHours = Number(process.env.MIN_AGE_HOURS ?? "24");
if (!Number.isFinite(minAgeHours) || minAgeHours < 1) throw new Error("MIN_AGE_HOURS must be at least 1");

const db = supabasePruneDb({
  url: required("SUPABASE_URL"),
  anonKey: required("SUPABASE_ANON_KEY"),
  token: required("ENVELOPE_PRUNE_TOKEN"),
  chainId,
  escrow,
  minAgeSeconds: Math.round(minAgeHours * 3600),
});

const started = Date.now();
try {
  const result = await pruneEnvelopes({
    db,
    orders,
    chainId,
    dryRun: flag("--dry"),
    force: flag("--force"),
    maxDelete,
    keepEscrows: flag("--foreign") ? deploymentEscrows(draft) : undefined,
    foreignOrders,
  });
  console.log(JSON.stringify({ at: new Date().toISOString(), chainId, escrow, ...result, ms: Date.now() - started }));
} catch (e) {
  console.log(JSON.stringify({ at: new Date().toISOString(), chainId, escrow, error: e instanceof Error ? e.message : String(e) }));
  process.exitCode = 1;
}
