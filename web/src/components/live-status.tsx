"use client";

import { useQuery } from "@tanstack/react-query";

import { deployment } from "@/lib/deployment";
import { readMarket } from "@/lib/escrow";
import { getAgents } from "@/lib/near";
import { agentOnline } from "@/lib/status";
import { formatPrice } from "@/lib/units";

import { Dot } from "./ui";

/** A one-line status chip read from the escrow and the NEAR agent contract. */
export function LiveStatus() {
  const market = useQuery({ queryKey: ["market", deployment.markets[0].token], queryFn: () => readMarket(deployment.markets[0]), refetchInterval: 30_000 });
  const agents = useQuery({ queryKey: ["near", "agents"], queryFn: getAgents, refetchInterval: 60_000 });
  const m = market.data;
  const agentUp = agentOnline(agents.data, Date.now()) === true;
  const fresh = m && m.fresh && m.feedOk && !m.oraclePaused;
  return (
    <div className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full border border-line/80 bg-bg/50 px-3 py-1 text-xs text-muted backdrop-blur-md">
      <span className="flex items-center gap-1.5">
        <Dot tone="live" /> Live on Robinhood Chain testnet
      </span>
      {m && (
        <span className="flex items-center gap-1.5">
          <Dot tone={fresh ? "live" : "wait"} />
          {deployment.markets[0].symbol} <span className="num text-ink">${formatPrice(m.feedPrice)}</span> {fresh ? "fresh" : "feed paused"}
        </span>
      )}
      {agents.data && (
        <span className="flex items-center gap-1.5">
          <Dot tone={agentUp ? "done" : "wait"} />
          {agentUp ? "Attested agent online" : "Agent offline, orders wait"}
        </span>
      )}
    </div>
  );
}
