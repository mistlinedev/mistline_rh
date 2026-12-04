"use client";

import { useQuery } from "@tanstack/react-query";

import { deployment, network } from "@/lib/deployment";
import { readMarket } from "@/lib/escrow";
import { agentLabel } from "@/lib/liveness";
import { useAgentLiveness } from "@/lib/use-agent";
import { formatPrice } from "@/lib/units";

import { Dot } from "./ui";

/** A one-line status chip read from the escrow, the NEAR agent contract and the agent's last tick. */
export function LiveStatus() {
  const market = useQuery({ queryKey: ["market", deployment.markets[0].token], queryFn: () => readMarket(deployment.markets[0]), refetchInterval: 30_000 });
  const { liveness } = useAgentLiveness();
  const agent = agentLabel(liveness);
  const m = market.data;
  const fresh = m && m.fresh && m.feedOk && !m.oraclePaused;
  return (
    <div className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full border border-line/80 bg-bg/50 px-3 py-1 text-xs text-muted backdrop-blur-md">
      <span className="flex items-center gap-1.5">
        <Dot tone="live" /> Live on {network.chainName}
      </span>
      {m && (
        <span className="flex items-center gap-1.5">
          <Dot tone={fresh ? "live" : "wait"} />
          {deployment.markets[0].symbol} <span className="num text-ink">${formatPrice(m.feedPrice)}</span> {fresh ? "fresh" : "feed paused"}
        </span>
      )}
      {liveness.state !== "checking" && (
        <span className="flex items-center gap-1.5" title={liveness.reason}>
          <Dot tone={agent.tone} />
          {agent.text}
        </span>
      )}
    </div>
  );
}
