// Owner side cleanup of the agents a deleted CVM left on the agent contract, used by
// `npm run tee -- delete`. Kept apart from deploy-tee.ts so it can be tested without a network.

export interface ListedAgent {
  account_id: string;
  validity: unknown;
}

/** One function call on the agent contract, owner signed. */
export type ContractCall = (methodName: "prune_agent" | "remove_agent", accountId: string) => Promise<void>;

/** True when the contract has no such method or no code at all, as a contract older than prune_agent answers. */
export function isMissingMethod(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message} ${JSON.stringify((error as { cause?: unknown }).cause ?? null)}` : String(error);
  return /MethodNotFound|CodeDoesNotExist|MethodResolveError/.test(text);
}

/**
 * Removes every listed agent: a Valid one with the owner's remove_agent, an invalid one with
 * prune_agent. A contract without prune_agent (the live code before the upgrade) answers
 * MethodNotFound, then the owner's remove_agent is used instead. Never throws, because it runs after
 * the CVM is already deleted. Returns the account ids it could not remove.
 */
export async function removeListedAgents(agents: ListedAgent[], call: ContractCall, log: (line: string) => void = console.log): Promise<string[]> {
  const left: string[] = [];
  for (const agent of agents) {
    try {
      if (agent.validity === "Valid") {
        await call("remove_agent", agent.account_id);
        log(`removed agent ${agent.account_id}`);
        continue;
      }
      try {
        await call("prune_agent", agent.account_id);
        log(`pruned agent ${agent.account_id}`);
      } catch (error) {
        if (!isMissingMethod(error)) throw error;
        await call("remove_agent", agent.account_id);
        log(`removed agent ${agent.account_id} (the contract has no prune_agent)`);
      }
    } catch (error) {
      left.push(agent.account_id);
      log(`could not remove agent ${agent.account_id}: ${error instanceof Error ? error.message.split("\n")[0].slice(0, 160) : "unknown"}`);
    }
  }
  return left;
}
