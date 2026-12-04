// NEAR network selection and account rules for npm run tee and npm run measurements. Pure, so the
// mainnet refusals are unit tested without touching a network.
import { join } from "node:path";
import { checkAccountNetwork, parseNearNetwork, type NearNetwork, type NearNetworkConfig } from "@veilstop/shared";

/**
 * Splits `--network <name>` or `--network=<name>` off the arguments, so steps that read positional
 * arguments (the upgrade step's wasm path) never see it.
 */
export function splitNetworkFlag(args: string[]): { args: string[]; network?: NearNetwork } {
  const rest: string[] = [];
  let network: NearNetwork | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    if (arg === "--network") value = args[++i] ?? "";
    else if (arg.startsWith("--network=")) value = arg.slice("--network=".length);
    else {
      rest.push(arg);
      continue;
    }
    const parsed = parseNearNetwork(value);
    if (network && network !== parsed) throw new Error(`--network given twice: ${network} and ${parsed}`);
    network = parsed;
  }
  return { args: rest, network };
}

/**
 * Env for a --network flag: NEAR_NETWORK, and DEPLOYMENT_FILE defaulting to
 * deployments/robinhood-<network>.json. The deployment file must then agree (config.ts checks it).
 */
export function networkEnv(network: NearNetwork | undefined, env: { NEAR_NETWORK?: string; DEPLOYMENT_FILE?: string }, root: string): { NEAR_NETWORK?: string; DEPLOYMENT_FILE?: string } {
  if (!network) return {};
  if (env.NEAR_NETWORK && env.NEAR_NETWORK !== network) throw new Error(`--network ${network} but NEAR_NETWORK is ${env.NEAR_NETWORK}`);
  return { NEAR_NETWORK: network, DEPLOYMENT_FILE: env.DEPLOYMENT_FILE || join(root, "deployments", `robinhood-${network}.json`) };
}

/**
 * The helper URL to create `accountId` through, or undefined when its key is already on disk.
 * Throws for a network without a helper (mainnet): this script never creates mainnet accounts.
 */
export function accountCreation(net: NearNetworkConfig, accountId: string, label: string, hasKey: boolean): string | undefined {
  checkAccountNetwork(net.network, accountId, label);
  if (hasKey) return undefined;
  if (!net.helperUrl) {
    throw new Error(
      `${label} ${accountId} has no key in ~/.near-credentials/${net.credentialsDir}. On ${net.network} this script never creates accounts: create and fund ${accountId} yourself, put its key file there, and rerun`,
    );
  }
  return net.helperUrl;
}

/** Error for an account that has a key on disk but is not on chain, on a network without a helper. */
export function missingAccountError(net: NearNetworkConfig, accountId: string, label: string): Error {
  return new Error(`${label} ${accountId} does not exist on NEAR ${net.network}, create and fund it first`);
}

/**
 * Contract and owner account ids for the contract step. With a helper (testnet) a missing contract id
 * is generated with the network's suffix and the sponsor owns the contract until the owner step, as
 * before. Without one (mainnet) both must be given in agentTee or as AGENT_CONTRACT_ID and
 * OWNER_ACCOUNT_ID, and the owner must not be the sponsor, whose key goes into the CVM (F-06).
 */
export function teeAccountIds(
  net: NearNetworkConfig,
  tee: { contractId?: string; ownerId?: string },
  given: { contractId?: string; ownerId?: string; sponsorId: string },
  random: () => string,
): { contractId: string; ownerId: string } {
  checkAccountNetwork(net.network, given.sponsorId, "sponsor");
  if (net.helperUrl) {
    const contractId = tee.contractId ?? `veilstop-agent-tee-${random()}${net.accountSuffix}`;
    return { contractId: checkAccountNetwork(net.network, contractId, "agent contract"), ownerId: given.sponsorId };
  }
  const pick = (fromFile: string | undefined, fromEnv: string | undefined, label: string, envName: string, field: string): string => {
    if (fromFile && fromEnv && fromFile !== fromEnv) throw new Error(`${envName} ${fromEnv} differs from agentTee.${field} ${fromFile}`);
    const id = fromFile ?? fromEnv;
    if (!id) throw new Error(`on ${net.network} the ${label} account must be given: set agentTee.${field} in the deployment file or ${envName}`);
    return checkAccountNetwork(net.network, id, label);
  };
  const contractId = pick(tee.contractId, given.contractId, "agent contract", "AGENT_CONTRACT_ID", "contractId");
  const ownerId = pick(tee.ownerId, given.ownerId, "owner", "OWNER_ACCOUNT_ID", "ownerId");
  if (ownerId === given.sponsorId) throw new Error(`on ${net.network} the owner must not be the sponsor ${given.sponsorId}, whose key goes into the CVM`);
  if (ownerId === contractId) throw new Error(`the owner must not be the agent contract account ${contractId}`);
  return { contractId, ownerId };
}

/** The cold owner for the owner step: generated with a helper, given (OWNER_ACCOUNT_ID) without one. */
export function coldOwnerId(net: NearNetworkConfig, pending: string | undefined, given: string | undefined, random: () => string): string {
  const id = pending ?? (net.helperUrl ? `mistline-owner-${random()}${net.accountSuffix}` : given);
  if (!id) throw new Error(`on ${net.network} the cold owner must be given as OWNER_ACCOUNT_ID, this script never creates mainnet accounts`);
  return checkAccountNetwork(net.network, id, "owner");
}
