import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type PublicClient } from "viem";

import { isLogRangeRefusal, marketTokensFromLogs } from "../src/mainnet-chain.ts";

const ESCROW = getAddress("0x00000000000000000000000000000000000e5c00");
const A = getAddress("0x000000000000000000000000000000000000000a");
const B = getAddress("0x000000000000000000000000000000000000000b");
const RANGE = new Error("Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.");

function fake(opts: { head?: bigint; chainId?: number; hash?: string; tokens?: Address[]; logsError?: Error; url?: string; calls?: string[] }): PublicClient {
  const calls = opts.calls ?? [];
  return {
    transport: { url: opts.url ?? "https://rpc.example/KEY" },
    getBlockNumber: async () => opts.head ?? 100n,
    getChainId: async () => opts.chainId ?? 4663,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      if (opts.head !== undefined && blockNumber > opts.head) throw new Error("block not found");
      return { hash: opts.hash ?? "0xaa" };
    },
    getContractEvents: async ({ toBlock }: { toBlock: bigint }) => {
      calls.push(`logs to ${toBlock}`);
      if (opts.logsError) throw opts.logsError;
      return (opts.tokens ?? []).map((token) => ({ args: { token } }));
    },
  } as unknown as PublicClient;
}

test("isLogRangeRefusal: range and size refusals only", () => {
  assert.equal(isLogRangeRefusal(RANGE), true);
  assert.equal(isLogRangeRefusal(new Error("query returned more than 10000 results")), true);
  assert.equal(isLogRangeRefusal(new Error("HTTP 429 Too Many Requests")), false);
  assert.equal(isLogRangeRefusal(new Error("Must be authenticated!")), false);
  assert.equal(isLogRangeRefusal(new Error("fetch failed")), false);
});

test("marketTokensFromLogs: the provider answer is used as is, pinned to its head", async () => {
  const calls: string[] = [];
  assert.deepEqual(await marketTokensFromLogs(fake({ head: 120n, tokens: [A, B, A], calls }), ESCROW, 1n, () => assert.fail("no fallback")), [A, B]);
  assert.deepEqual(calls, ["logs to 120"]);
});

test("marketTokensFromLogs: falls back on a range refusal only, to the same head, and names the host (F11-05)", async () => {
  const lines: string[] = [];
  const calls: string[] = [];
  const got = await marketTokensFromLogs(fake({ head: 120n, logsError: RANGE }), ESCROW, 1n, () => fake({ head: 130n, tokens: [A], url: "https://public.example/path", calls }), (l) => lines.push(l));
  assert.deepEqual(got, [A]);
  assert.deepEqual(calls, ["logs to 120"]);
  assert.match(lines.join(), /read from public\.example \(the provider refused the range\)/);
  assert.equal(await marketTokensFromLogs(fake({ logsError: new Error("HTTP 429") }), ESCROW, 1n, () => assert.fail("no fallback on a 429")), undefined);
});

test("marketTokensFromLogs: a fallback on another chain, another block or behind the head is not trusted (F11-04)", async () => {
  const provider = () => fake({ head: 120n, logsError: RANGE });
  assert.equal(await marketTokensFromLogs(provider(), ESCROW, 1n, () => fake({ head: 130n, chainId: 46630, tokens: [A] }), () => {}), undefined);
  assert.equal(await marketTokensFromLogs(provider(), ESCROW, 1n, () => fake({ head: 130n, hash: "0xbb", tokens: [A] }), () => {}), undefined);
});

test("marketTokensFromLogs: a fallback a few blocks behind is compared and scanned at its own head", async () => {
  const calls: string[] = [];
  assert.deepEqual(await marketTokensFromLogs(fake({ head: 120n, logsError: RANGE }), ESCROW, 1n, () => fake({ head: 118n, tokens: [A], calls }), () => {}), [A]);
  assert.deepEqual(calls, ["logs to 118"]);
});
