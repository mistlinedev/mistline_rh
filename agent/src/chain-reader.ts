import type { Address, PublicClient } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import type { MarketView } from "./decide.ts";
import type { Round } from "./feed-history.ts";
import type { EscrowOrder, EscrowReader } from "./orderbook.ts";

const roundOutputs = [
  { name: "roundId", type: "uint80" },
  { name: "answer", type: "int256" },
  { name: "startedAt", type: "uint256" },
  { name: "updatedAt", type: "uint256" },
  { name: "answeredInRound", type: "uint80" },
] as const;

/** The two AggregatorV3 reads the trailing stop history needs. */
const aggregatorAbi = [
  { type: "function", name: "latestRoundData", stateMutability: "view", inputs: [], outputs: roundOutputs },
  { type: "function", name: "getRoundData", stateMutability: "view", inputs: [{ name: "roundId", type: "uint80" }], outputs: roundOutputs },
] as const;

/** Reads the escrow through Multicall3, in batches so a large book stays one call per batch. */
export function chainReader(client: PublicClient, escrow: Address, multicall3: Address, batch = 200): EscrowReader {
  return {
    async nextOrderId() {
      return client.readContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "nextOrderId" });
    },
    async getOrders(ids) {
      const out: EscrowOrder[] = [];
      for (let i = 0; i < ids.length; i += batch) {
        const results = await client.multicall({
          multicallAddress: multicall3,
          allowFailure: false,
          contracts: ids.slice(i, i + batch).map((id) => ({ address: escrow, abi: veilstopEscrowAbi, functionName: "getOrder" as const, args: [id] as const })),
        });
        out.push(...(results as unknown as EscrowOrder[]));
      }
      return out;
    },
    async marketFeed(token) {
      const m = await client.readContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "getMarket", args: [token] });
      return m.feed;
    },
    async marketPriceScale(token) {
      const m = await client.readContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "getMarket", args: [token] });
      return m.priceScale;
    },
    async latestRound(feed) {
      const [roundId, answer, , updatedAt] = await client.readContract({ address: feed, abi: aggregatorAbi, functionName: "latestRoundData" });
      return { roundId, answer, updatedAt };
    },
    async rounds(feed, ids) {
      const out: (Round | undefined)[] = [];
      for (let i = 0; i < ids.length; i += batch) {
        const results = await client.multicall({
          multicallAddress: multicall3,
          allowFailure: true,
          contracts: ids.slice(i, i + batch).map((id) => ({ address: feed, abi: aggregatorAbi, functionName: "getRoundData" as const, args: [id] as const })),
        });
        for (const r of results) {
          if (r.status !== "success") {
            out.push(undefined);
            continue;
          }
          const [roundId, answer, , updatedAt] = r.result;
          out.push(answer > 0n && updatedAt > 0n ? { roundId, answer, updatedAt } : undefined);
        }
      }
      return out;
    },
    async marketStatus(token) {
      const s = await client.readContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "marketStatus", args: [token] });
      return { enabled: s.enabled, feedOk: s.feedOk, fresh: s.fresh, oraclePaused: s.oraclePaused, withinBand: s.withinBand, feedPrice: s.feedPrice } satisfies MarketView;
    },
  };
}
