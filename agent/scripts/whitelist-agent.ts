// Local mode only: the owner whitelists the agent account that this machine derives from the
// sponsor key, so it can register without a TEE attestation.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Account } from "near-api-js";

import { config } from "../src/config.ts";
import { createAgent, nearProvider } from "../src/agent.ts";

if (!config.localMode) throw new Error("Whitelisting is only for local mode");
// Local mode is a testnet development path. The owner key path below is testnet's too.
if (config.nearNetwork !== "testnet") throw new Error(`whitelist-agent is testnet only, the deployment file is on NEAR ${config.nearNetwork}`);
const agent = await createAgent();
const agentId = agent.accountId();
const ownerKey = JSON.parse(
  readFileSync(join(homedir(), ".near-credentials", "testnet", `${config.sponsorAccountId}.json`), "utf8"),
).private_key;
const owner = new Account(config.sponsorAccountId, nearProvider, ownerKey);
await owner.callFunction({
  contractId: config.agentContractId,
  methodName: "whitelist_agent_for_local",
  args: { account_id: agentId },
  gas: 100_000_000_000_000n,
});
console.log(`whitelisted ${agentId}`);
