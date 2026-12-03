"use client";

import { useQuery } from "@tanstack/react-query";

import { judgeAgent, readRelay, type AgentLiveness, type RelayReading } from "./liveness.ts";
import { getAgents } from "./near.ts";

/**
 * The NEAR registry and the agent's last tick (through /api/agent-status), judged together. Every
 * component shares the two query keys, so a page makes one request of each. A failed relay read
 * counts as unreadable, which falls back to the registry and never reads as offline.
 */
export function useAgentLiveness() {
  const agents = useQuery({ queryKey: ["near", "agents"], queryFn: getAgents, refetchInterval: 60_000 });
  const relay = useQuery({ queryKey: ["agent", "status"], queryFn: () => readRelay(), refetchInterval: 30_000, retry: 1 });
  const reading: RelayReading | undefined = relay.isError ? "unreadable" : relay.data;
  const liveness: AgentLiveness = judgeAgent(agents.data, reading, Date.now());
  return { agents, relay, liveness };
}
