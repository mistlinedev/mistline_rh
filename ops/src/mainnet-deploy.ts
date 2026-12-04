// Pure parts of the mainnet deploy (scripts/deploy-mainnet.ts): arguments, the deploy key, the
// chain, delay and role guards, the on-chain market checks, the plan of what is left to send, and
// the read-back that decides whether a deployment is complete. No network access here, so every
// guard is covered by test/mainnet-deploy.test.ts.
import { getAddress, getContractAddress, isAddress, keccak256, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { robinhoodMainnet } from "@veilstop/shared";

import {
  CHANGE_DELAY_SECONDS,
  CHECK_ORACLE_PAUSED,
  FEED_DECIMALS,
  MAINNET_CHAIN_ID,
  MAX_CHANGE_DELAY_SECONDS,
  MAX_DEVIATION_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_CHANGE_DELAY_SECONDS,
  MULTICALL3,
  UNISWAP_V3_FACTORY,
  TOKEN_DECIMALS,
  USDG,
  USDG_DECIMALS,
  type MainnetMarketSpec,
} from "./mainnet-config.ts";

export type Command = "check" | "deploy" | "roles" | "recover";

export interface Options {
  command: Command;
  admin?: Address;
  agent?: Address;
  /** Address to check from when no deploy key is configured (check and roles only). */
  deployer?: Address;
  changeDelay: bigint;
  /** Required to broadcast on chain 4663. */
  allowMainnet: boolean;
  /** Finish a deployment whose escrow exists but whose setup stopped half way. */
  resume: boolean;
  /** roles only: rewrite the deployment file from the read-back. */
  write: boolean;
  /** deploy only: broadcast even though some market caps are still a proposal. */
  acceptProposedCaps: boolean;
  /** recover only: the escrow to rebuild the deployment file for. */
  recover?: Address;
}

export const USAGE =
  "usage: npm run mainnet -- check|deploy|roles --admin <address> --agent <address> [--change-delay <seconds>] [--deployer <address>] [--allow-mainnet] [--resume] [--accept-proposed-caps] [--write]\n" +
  "       npm run mainnet -- recover <escrow address> --admin <address> --agent <address> [--deployer <address>]";

const KEY_LIKE = /(^|[^0-9a-f])(0x)?[0-9a-f]{64}($|[^0-9a-f])/i;

/** Parses the command line. Refuses anything that looks like a private key, since argv ends up in shell history. */
export function parseArgs(argv: readonly string[]): Options {
  for (const arg of argv) {
    if (KEY_LIKE.test(arg)) throw new Error("an argument looks like a private key: keys go in MAINNET_DEPLOYER_KEY_FILE or MAINNET_DEPLOYER_PRIVATE_KEY, never on the command line");
  }
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "deploy" && command !== "roles" && command !== "recover") throw new Error(USAGE);
  const options: Options = { command, changeDelay: BigInt(CHANGE_DELAY_SECONDS), allowMainnet: false, resume: false, write: false, acceptProposedCaps: false };
  if (command === "recover") {
    const target = rest.shift();
    if (target === undefined || target.startsWith("--")) throw new Error(`recover needs the escrow address\n${USAGE}`);
    options.recover = address(target, "recover");
  }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--admin") options.admin = address(value(), "--admin");
    else if (flag === "--agent") options.agent = address(value(), "--agent");
    else if (flag === "--deployer") options.deployer = address(value(), "--deployer");
    else if (flag === "--change-delay") {
      const v = value();
      if (!/^[0-9]+$/.test(v)) throw new Error(`--change-delay takes whole seconds, got ${v}`);
      options.changeDelay = BigInt(v);
    } else if (flag === "--allow-mainnet") options.allowMainnet = true;
    else if (flag === "--resume") options.resume = true;
    else if (flag === "--write" && command === "roles") options.write = true;
    else if (flag === "--accept-proposed-caps" && command !== "roles" && command !== "recover") options.acceptProposedCaps = true;
    else throw new Error(`unknown argument ${flag}\n${USAGE}`);
  }
  return options;
}

function address(value: string, name: string): Address {
  if (!isAddress(value, { strict: false })) throw new Error(`${name} is not an address: ${value}`);
  return getAddress(value);
}

const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;

/**
 * The deploy-only key, from MAINNET_DEPLOYER_KEY_FILE (a path to a file holding the key) or
 * MAINNET_DEPLOYER_PRIVATE_KEY. Error messages never contain the key. Refuses the testnet deployer
 * key (DEPLOYER_PRIVATE_KEY), so a key used elsewhere cannot become the mainnet deployer by accident.
 * Returns undefined when neither variable is set.
 */
export function loadDeployerKey(env: Record<string, string | undefined>, readFile: (path: string) => string): Hex | undefined {
  const file = env.MAINNET_DEPLOYER_KEY_FILE;
  const inline = env.MAINNET_DEPLOYER_PRIVATE_KEY;
  if (file && inline) throw new Error("set MAINNET_DEPLOYER_KEY_FILE or MAINNET_DEPLOYER_PRIVATE_KEY, not both");
  if (!file && !inline) return undefined;
  let raw: string;
  if (file) {
    try {
      raw = readFile(file);
    } catch {
      throw new Error("MAINNET_DEPLOYER_KEY_FILE cannot be read");
    }
  } else {
    raw = inline as string;
  }
  let key = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(key)) key = `0x${key}`;
  if (!PRIVATE_KEY.test(key)) throw new Error(`${file ? "MAINNET_DEPLOYER_KEY_FILE" : "MAINNET_DEPLOYER_PRIVATE_KEY"} does not hold one 32 byte hex private key`);
  const testnet = env.DEPLOYER_PRIVATE_KEY?.trim().toLowerCase().replace(/^(?!0x)/, "0x");
  if (testnet && testnet === key.toLowerCase()) throw new Error("the mainnet deploy key is the testnet DEPLOYER_PRIVATE_KEY: use a fresh deploy-only key");
  return key as Hex;
}

/** Refuses any chain but Robinhood Chain mainnet, and a broadcast there without --allow-mainnet. */
export function assertChain(chainId: number, command: Command, allowMainnet: boolean): void {
  if (chainId !== MAINNET_CHAIN_ID) {
    throw new Error(`wrong chain: the RPC answers chain ${chainId}, this config is for Robinhood Chain mainnet (${MAINNET_CHAIN_ID})`);
  }
  if (command === "deploy" && !allowMainnet) {
    throw new Error(`chain ${MAINNET_CHAIN_ID} is mainnet: deploy broadcasts only with --allow-mainnet`);
  }
}

/** Refuses a change delay under the mainnet floor (review V6-11) or above the escrow's maximum. */
export function assertChangeDelay(chainId: number, delay: bigint): void {
  if (delay > BigInt(MAX_CHANGE_DELAY_SECONDS)) throw new Error(`change delay ${delay} s is above the escrow's maximum of ${MAX_CHANGE_DELAY_SECONDS} s`);
  if (chainId === MAINNET_CHAIN_ID && delay < BigInt(MIN_CHANGE_DELAY_SECONDS)) {
    throw new Error(`change delay ${delay} s is below the mainnet floor of ${MIN_CHANGE_DELAY_SECONDS} s (24 hours)`);
  }
}

/** Refuses a missing role, a role held by the deployer, and one address in both roles. */
export function assertRoles(roles: { deployer?: Address; admin?: Address; agent?: Address }): asserts roles is { deployer: Address; admin: Address; agent: Address } {
  const { deployer, admin, agent } = roles;
  if (!admin) throw new Error(`--admin is required\n${USAGE}`);
  if (!agent) throw new Error(`--agent is required\n${USAGE}`);
  if (!deployer) throw new Error("no deployer: set MAINNET_DEPLOYER_KEY_FILE or MAINNET_DEPLOYER_PRIVATE_KEY, or pass --deployer <address> to check");
  if (admin === zeroAddress || agent === zeroAddress) throw new Error("admin and agent cannot be the zero address");
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  if (same(admin, deployer)) throw new Error("the admin is the deployer: ownership must leave the deploy key");
  if (same(agent, deployer)) throw new Error("the agent is the deployer: the deploy key must hold no role");
  if (same(admin, agent)) throw new Error("the admin and the agent are the same address: the owner key must not also execute orders");
}

export interface SideCaps {
  maxOrder: bigint;
  maxOpen: bigint;
  minOrder: bigint;
}

/** Caps of a spec in base units: Stock Token for the sell side, USDG for the buy side. */
export function capsUnits(spec: MainnetMarketSpec): { sell: SideCaps; buy: SideCaps } {
  const side = (s: MainnetMarketSpec["sell"], decimals: number): SideCaps => ({
    maxOrder: parseUnits(s.maxOrder, decimals),
    maxOpen: parseUnits(s.maxOpen, decimals),
    minOrder: parseUnits(s.minOrder, decimals),
  });
  return { sell: side(spec.sell, TOKEN_DECIMALS), buy: side(spec.buy, USDG_DECIMALS) };
}

export interface MarketInput {
  feed: Address;
  pool: Address;
  maxStaleness: number;
  maxDeviationBps: number;
  maxSlippageBps: number;
  checkOraclePaused: boolean;
}

/** The escrow's setMarket input for a spec. */
export function marketInput(spec: MainnetMarketSpec): MarketInput {
  return {
    feed: spec.feed,
    pool: spec.pool,
    maxStaleness: spec.maxStaleness,
    maxDeviationBps: MAX_DEVIATION_BPS,
    maxSlippageBps: MAX_SLIPPAGE_BPS,
    checkOraclePaused: CHECK_ORACLE_PAUSED,
  };
}

/** What the chain says about one market's token, feed and pool before it is used. */
export interface MarketReads {
  tokenHasCode: boolean;
  tokenSymbol: string;
  tokenDecimals: number;
  oraclePaused: boolean;
  feedHasCode: boolean;
  feedDescription: string;
  feedDecimals: number;
  feedAnswer: bigint;
  feedUpdatedAt: bigint;
  poolHasCode: boolean;
  poolToken0: Address;
  poolToken1: Address;
  poolFee: number;
  /** The pool the Uniswap v3 factory returns for (token, USDG, fee). */
  factoryPool: Address;
  usdgDecimals: number;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Every way the chain disagrees with a market spec. An empty list means the market may be used. */
export function marketProblems(spec: MainnetMarketSpec, r: MarketReads): string[] {
  const p: string[] = [];
  const s = spec.symbol;
  if (!r.tokenHasCode) p.push(`${s}: no contract at token ${spec.token}`);
  if (r.tokenSymbol !== s) p.push(`${s}: token symbol is ${JSON.stringify(r.tokenSymbol)}, expected ${JSON.stringify(s)}`);
  if (r.tokenDecimals !== TOKEN_DECIMALS) p.push(`${s}: token has ${r.tokenDecimals} decimals, expected ${TOKEN_DECIMALS}`);
  if (CHECK_ORACLE_PAUSED && r.oraclePaused) p.push(`${s}: the token's oraclePaused() is true`);
  if (!r.feedHasCode) p.push(`${s}: no contract at feed ${spec.feed}`);
  if (r.feedDescription !== spec.feedDescription) p.push(`${s}: feed description is ${JSON.stringify(r.feedDescription)}, expected ${JSON.stringify(spec.feedDescription)}`);
  if (r.feedDecimals !== FEED_DECIMALS) p.push(`${s}: feed has ${r.feedDecimals} decimals, expected ${FEED_DECIMALS}`);
  if (r.feedAnswer <= 0n) p.push(`${s}: feed answer ${r.feedAnswer} is not positive`);
  if (r.usdgDecimals !== USDG_DECIMALS) p.push(`USDG has ${r.usdgDecimals} decimals, expected ${USDG_DECIMALS}`);
  if (!r.poolHasCode) p.push(`${s}: no contract at pool ${spec.pool}`);
  const [want0, want1] = spec.stockIsToken0 ? [spec.token, USDG] : [USDG, spec.token];
  const hasToken = eq(r.poolToken0, spec.token) || eq(r.poolToken1, spec.token);
  const hasUsdg = eq(r.poolToken0, USDG) || eq(r.poolToken1, USDG);
  if (!hasToken || !hasUsdg) {
    p.push(`${s}: pool ${spec.pool} pairs ${r.poolToken0} and ${r.poolToken1}, not ${s} and USDG`);
  } else if (!eq(r.poolToken0, want0) || !eq(r.poolToken1, want1)) {
    p.push(`${s}: pool token order is ${r.poolToken0}/${r.poolToken1}, expected ${s} as token${spec.stockIsToken0 ? 0 : 1}`);
  }
  if (r.poolFee !== spec.fee) p.push(`${s}: pool fee is ${r.poolFee}, expected ${spec.fee}`);
  if (!eq(r.factoryPool, spec.pool)) p.push(`${s}: the Uniswap v3 factory returns pool ${r.factoryPool} for ${s}/USDG at fee ${spec.fee}, not ${spec.pool}`);
  return p;
}

/**
 * True when `onChain` is the runtime code of the build, with the immutables (USDG, its decimals and
 * the change delay) masked on both sides, so the read-back proves the escrow runs this source.
 */
export function codeMatches(built: Hex, immutables: Record<string, { start: number; length: number }[]>, onChain: Hex): boolean {
  const a = Buffer.from(built.slice(2), "hex");
  const b = Buffer.from(onChain.slice(2), "hex");
  if (a.length !== b.length || a.length === 0) return false;
  for (const refs of Object.values(immutables)) {
    for (const { start, length } of refs) {
      a.fill(0, start, start + length);
      b.fill(0, start, start + length);
    }
  }
  return a.equals(b);
}

/** One market as the escrow stores it. */
export interface ChainMarket {
  enabled: boolean;
  checkOraclePaused: boolean;
  tokenIsToken0: boolean;
  feedDecimals: number;
  maxStaleness: number;
  maxDeviationBps: number;
  maxSlippageBps: number;
  feed: Address;
  pool: Address;
  priceScale: bigint;
}

/** Everything the read-back looks at, all read from the chain. */
export interface EscrowReads {
  codeMatchesBuild: boolean;
  owner: Address;
  pendingOwner: Address;
  agent: Address;
  pendingAgent: { agent: Address; readyAt: bigint };
  changeDelay: bigint;
  usdg: Address;
  paused: boolean;
  /** Tokens of every MarketUpdated event since the escrow block. */
  marketTokens: Address[];
  markets: Record<string, { config: ChainMarket; caps: { sell: SideCaps; buy: SideCaps }; pendingReadyAt: bigint; status: { feedOk: boolean } }>;
}

export interface Expected {
  deployer: Address;
  admin: Address;
  agent: Address;
  changeDelay: bigint;
  markets: readonly MainnetMarketSpec[];
}

export type Handover = "accepted" | "pending" | "none";

/**
 * Compares the escrow with the intended deployment. "pending" means the deployer still owns the
 * escrow and the admin is the pending owner: right after deploy, until the admin calls
 * acceptOwnership. "accepted" means the admin owns it and nothing is pending. Anything else, like a
 * pending owner other than the admin or a role on the deployer, is a problem.
 */
export function readbackProblems(e: Expected, r: EscrowReads): { problems: string[]; handover: Handover } {
  const p: string[] = [];
  if (!r.codeMatchesBuild) p.push("escrow runtime code does not match contracts/out (run forge build on the deployed revision)");
  let handover: Handover = "none";
  // An admin equal to the deployer would make a deploy key that still owns the escrow look handed over.
  if (eq(e.admin, e.deployer)) p.push(`the expected admin is the deployer ${e.deployer}: pass the real admin with --admin`);
  if (eq(r.owner, e.deployer)) {
    if (eq(r.pendingOwner, e.admin) && !eq(e.admin, e.deployer)) handover = "pending";
    else p.push(`ownership not handed over: the deployer owns the escrow and the pending owner is ${r.pendingOwner}, not the admin ${e.admin}`);
  } else if (eq(r.owner, e.admin) && eq(r.pendingOwner, zeroAddress)) handover = "accepted";
  else p.push(`owner is ${r.owner} with pending owner ${r.pendingOwner}, expected the admin ${e.admin}`);
  if (eq(r.pendingOwner, e.deployer)) p.push("the deployer is the pending owner");
  if (!eq(r.agent, e.agent)) p.push(`agent is ${r.agent}, expected ${e.agent}`);
  if (eq(r.agent, e.deployer)) p.push("the deployer is the agent");
  if (r.pendingAgent.readyAt !== 0n) p.push(`an agent change to ${r.pendingAgent.agent} is queued`);
  if (r.changeDelay !== e.changeDelay) p.push(`change delay is ${r.changeDelay} s, expected ${e.changeDelay} s`);
  if (r.changeDelay < BigInt(MIN_CHANGE_DELAY_SECONDS)) p.push(`change delay ${r.changeDelay} s is below the mainnet floor`);
  if (!eq(r.usdg, USDG)) p.push(`escrow USDG is ${r.usdg}, expected ${USDG}`);
  if (r.paused) p.push("the escrow is paused");
  const wanted = new Set(e.markets.map((m) => m.token.toLowerCase()));
  for (const t of r.marketTokens) if (!wanted.has(t.toLowerCase())) p.push(`a market outside the launch set exists for token ${t}`);
  // Positive control (audit F11-04): a scan that misses a market the escrow holds is incomplete, so
  // its silence about outside markets proves nothing.
  const seen = new Set(r.marketTokens.map((t) => t.toLowerCase()));
  for (const spec of e.markets) {
    const m = r.markets[spec.symbol];
    if (m && !eq(m.config.feed, zeroAddress) && !seen.has(spec.token.toLowerCase())) p.push(`${spec.symbol}: set on the escrow but missing from the MarketUpdated logs, the log scan is incomplete`);
  }
  for (const spec of e.markets) {
    const m = r.markets[spec.symbol];
    if (!m) {
      p.push(`${spec.symbol}: not read`);
      continue;
    }
    p.push(...marketConfigProblems(spec, m.config));
    if (!sameCaps(m.caps, capsUnits(spec))) p.push(`${spec.symbol}: caps on chain differ from the config`);
    if (m.pendingReadyAt !== 0n) p.push(`${spec.symbol}: a market change is queued`);
    if (!m.status.feedOk) p.push(`${spec.symbol}: the feed does not give a usable answer`);
  }
  return { problems: p, handover };
}

/** How a stored market differs from its spec. */
export function marketConfigProblems(spec: MainnetMarketSpec, c: ChainMarket): string[] {
  const p: string[] = [];
  const s = spec.symbol;
  const want = marketInput(spec);
  if (eq(c.feed, zeroAddress)) return [`${s}: no market on the escrow`];
  if (!c.enabled) p.push(`${s}: market disabled`);
  if (!eq(c.feed, want.feed)) p.push(`${s}: feed is ${c.feed}, expected ${want.feed}`);
  if (!eq(c.pool, want.pool)) p.push(`${s}: pool is ${c.pool}, expected ${want.pool}`);
  if (c.tokenIsToken0 !== spec.stockIsToken0) p.push(`${s}: token order on the escrow differs from the config`);
  if (c.feedDecimals !== FEED_DECIMALS) p.push(`${s}: feed decimals ${c.feedDecimals}`);
  if (c.maxStaleness !== want.maxStaleness) p.push(`${s}: maxStaleness ${c.maxStaleness}, expected ${want.maxStaleness}`);
  if (c.maxDeviationBps !== want.maxDeviationBps) p.push(`${s}: maxDeviationBps ${c.maxDeviationBps}, expected ${want.maxDeviationBps}`);
  if (c.maxSlippageBps !== want.maxSlippageBps) p.push(`${s}: maxSlippageBps ${c.maxSlippageBps}, expected ${want.maxSlippageBps}`);
  if (c.checkOraclePaused !== want.checkOraclePaused) p.push(`${s}: checkOraclePaused ${c.checkOraclePaused}, expected ${want.checkOraclePaused}`);
  const scale = 10n ** BigInt(TOKEN_DECIMALS + FEED_DECIMALS - USDG_DECIMALS);
  if (c.priceScale !== scale) p.push(`${s}: priceScale ${c.priceScale}, expected ${scale}`);
  return p;
}

export function sameCaps(a: { sell: SideCaps; buy: SideCaps }, b: { sell: SideCaps; buy: SideCaps }): boolean {
  const side = (x: SideCaps, y: SideCaps) => x.maxOrder === y.maxOrder && x.maxOpen === y.maxOpen && x.minOrder === y.minOrder;
  return side(a.sell, b.sell) && side(a.buy, b.buy);
}

export type Action = { kind: "deploy" } | { kind: "setMarket"; symbol: string } | { kind: "setCaps"; symbol: string } | { kind: "transferOwnership" };

/** What the chain holds of a deployment, for the plan. */
export interface ChainState {
  escrow?: { owner: Address; pendingOwner: Address; markets: Record<string, { config: ChainMarket; caps: { sell: SideCaps; buy: SideCaps } }> };
}

/**
 * The transactions still to send, in order: the escrow, each market, its caps, then the ownership
 * handover last so the deployer can still configure. Refuses a market that exists with another
 * configuration, since changing it needs the timelock and the admin.
 */
export function plan(e: Expected, state: ChainState): Action[] {
  const actions: Action[] = [];
  if (!state.escrow) {
    actions.push({ kind: "deploy" });
    for (const spec of e.markets) actions.push({ kind: "setMarket", symbol: spec.symbol }, { kind: "setCaps", symbol: spec.symbol });
    actions.push({ kind: "transferOwnership" });
    return actions;
  }
  const { owner, pendingOwner, markets } = state.escrow;
  if (!eq(owner, e.deployer)) throw new Error(`the deployer no longer owns the escrow (owner ${owner}): nothing to resume, use roles`);
  for (const spec of e.markets) {
    const m = markets[spec.symbol];
    if (!m || eq(m.config.feed, zeroAddress)) actions.push({ kind: "setMarket", symbol: spec.symbol });
    else {
      const problems = marketConfigProblems(spec, m.config);
      if (problems.length > 0) throw new Error(`${spec.symbol} exists on the escrow with another configuration: ${problems.join(", ")}`);
    }
    if (!m || !sameCaps(m.caps, capsUnits(spec))) actions.push({ kind: "setCaps", symbol: spec.symbol });
  }
  if (!eq(pendingOwner, e.admin)) actions.push({ kind: "transferOwnership" });
  return actions;
}

/**
 * Decides whether deploy may run given the deployment file and the deployer's pending nonce. A
 * complete or handed over deployment is never deployed again. A half finished one continues only
 * with --resume. A fresh deploy needs a deploy key that has never sent a transaction, so a lost
 * deployment file cannot lead to a second escrow. A file written before the deploy transaction was
 * confirmed (`recordedDeploy`) allows a fresh deploy only when that transaction never landed and
 * the nonce it used is still free, so the new one takes the same nonce and the same address.
 */
export function assertDeployAllowed(input: {
  fileEscrow?: Address;
  escrowHasCode: boolean;
  handover: Handover | "unknown";
  resume: boolean;
  deployerNonce: number;
  recordedDeploy?: { hash: Hex; nonce: number; receipt: "success" | "reverted" | "missing" };
}): "fresh" | "resume" {
  const { fileEscrow, escrowHasCode, handover, resume, deployerNonce, recordedDeploy } = input;
  if (fileEscrow) {
    if (!escrowHasCode) {
      if (!recordedDeploy) throw new Error(`the deployment file names escrow ${fileEscrow} but it has no code on this chain: move the file away if it belongs to another chain`);
      if (recordedDeploy.receipt === "reverted") throw new Error(`the recorded deploy transaction ${recordedDeploy.hash} reverted and used the deploy key's nonce: use a fresh deploy key`);
      if (recordedDeploy.receipt === "missing" && deployerNonce === recordedDeploy.nonce && deployerNonce === 0) return "fresh";
      throw new Error(`the recorded deploy transaction ${recordedDeploy.hash} did not create escrow ${fileEscrow} and the deploy key's nonce is ${deployerNonce}: find the escrow on the explorer and run recover <address>`);
    }
    if (handover === "pending" || handover === "accepted") throw new Error(`existing deployment: escrow ${fileEscrow} is already deployed and handed over (${handover}), use roles to read it`);
    if (!resume) throw new Error(`existing deployment: escrow ${fileEscrow} is deployed but not finished, pass --resume to finish it`);
    return "resume";
  }
  if (resume) throw new Error("--resume needs a deployment file with an escrow");
  if (deployerNonce !== 0) throw new Error(`the deploy key has already sent ${deployerNonce} transaction(s): a deploy-only key must be fresh, and the file may be missing for an escrow it deployed (rebuild it with recover <address>)`);
  return "fresh";
}

/**
 * Refuses to go on while the deployer has transactions in flight: the nonce at "latest" and at
 * "pending" differ. A deploy or setup transaction from a run that timed out may still land, and a
 * rerun that ignored it would send it again (a second escrow, or a duplicate setMarket). Returns the
 * nonce every planned transaction is numbered from.
 */
export function assertNoTxInFlight(latest: number, pending: number): number {
  if (pending !== latest) {
    throw new Error(`the deploy key has ${pending - latest} transaction(s) in flight (nonce ${latest} confirmed, ${pending} pending): wait until they land or drop, then rerun`);
  }
  return pending;
}

/** The nonce at which `deployer` created `escrow`, searched below `nonceLimit`. Undefined when it did not create it. */
export function creationNonce(deployer: Address, escrow: Address, nonceLimit: number): number | undefined {
  for (let n = 0; n < nonceLimit; n++) if (eq(getContractAddress({ from: deployer, nonce: BigInt(n) }), escrow)) return n;
  return undefined;
}

/** Refuses to resume a deployment file that was started for another admin, agent or deployer. */
export function assertSameIntent(file: { deployer?: string; admin?: string; agent?: string }, roles: { deployer: Address; admin: Address; agent: Address }): void {
  for (const role of ["deployer", "admin", "agent"] as const) {
    const recorded = file[role];
    if (recorded && !eq(recorded, roles[role])) throw new Error(`the deployment file was started with ${role} ${recorded}, this run has ${roles[role]}`);
  }
}

/** Refuses a broadcast while any market's caps are a proposal, unless the owner accepted them with --accept-proposed-caps. */
export function assertCapsDecided(markets: readonly MainnetMarketSpec[], acceptProposed: boolean): string[] {
  const proposed = markets.filter((m) => m.capsStatus === "proposal").map((m) => m.symbol);
  if (proposed.length > 0 && !acceptProposed) {
    throw new Error(`the caps of ${proposed.join(", ")} are still a proposal: decide them in the config, or pass --accept-proposed-caps to deploy them as they are`);
  }
  return proposed;
}

/**
 * Refuses a build that cannot be tied to a commit: uncommitted changes under contracts/ (the output
 * of `git status --porcelain -- contracts`), or a source newer than the artifact in contracts/out.
 */
export function assertBuildTraceable(input: { porcelain: string; artifactMtimeMs: number; newestSourceMtimeMs: number }): void {
  const dirty = input.porcelain.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (dirty.length > 0) throw new Error(`contracts/ has uncommitted changes (${dirty.length} path(s), first ${dirty[0].trim()}): commit them so the bytecode maps to a commit`);
  if (input.newestSourceMtimeMs > input.artifactMtimeMs) throw new Error("a contract source is newer than contracts/out: run forge build before deploying");
}

/** The build facts the deployment file records: the commit and the hash of the creation and runtime code. */
export function buildFacts(commit: string, bytecode: Hex, deployedBytecode: Hex) {
  return { commit, bytecodeKeccak: keccak256(bytecode), deployedBytecodeKeccak: keccak256(deployedBytecode) };
}

/**
 * The USD price of the stock in the pool, with FEED_DECIMALS decimals, from slot0's sqrtPriceX96.
 * Uniswap prices token1 in token0 base units, so the 18 and 6 decimal tokens add a 1e12 factor.
 */
export function poolPriceUsd(sqrtPriceX96: bigint, stockIsToken0: boolean): bigint {
  const scale = 10n ** BigInt(TOKEN_DECIMALS - USDG_DECIMALS + FEED_DECIMALS);
  const q192 = 1n << 192n;
  const p2 = sqrtPriceX96 * sqrtPriceX96;
  if (p2 === 0n) return 0n;
  return stockIsToken0 ? (p2 * scale) / q192 : (q192 * scale) / p2;
}

/**
 * Pool facts that make a market unusable right now: no in-range liquidity, or a pool price outside
 * the escrow's deviation band around the feed. Also returns a warning for a stale feed.
 */
export function poolProblems(spec: MainnetMarketSpec, r: { liquidity: bigint; sqrtPriceX96: bigint; feedAnswer: bigint; feedAgeSeconds: number }): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const s = spec.symbol;
  if (r.feedAgeSeconds > spec.maxStaleness) warnings.push(`${s}: the feed answer is ${(r.feedAgeSeconds / 3600).toFixed(1)} h old, above maxStaleness ${spec.maxStaleness / 3600} h (market closed?)`);
  if (r.liquidity === 0n) problems.push(`${s}: pool ${spec.pool} has no in-range liquidity`);
  const pool = poolPriceUsd(r.sqrtPriceX96, spec.stockIsToken0);
  if (r.feedAnswer > 0n) {
    const diff = pool > r.feedAnswer ? pool - r.feedAnswer : r.feedAnswer - pool;
    const bps = (diff * 10_000n) / r.feedAnswer;
    if (bps > BigInt(MAX_DEVIATION_BPS)) problems.push(`${s}: pool price ${formatPrice(pool)} is ${bps} bps from the feed ${formatPrice(r.feedAnswer)}, above the ${MAX_DEVIATION_BPS} bps band`);
  }
  return { problems, warnings };
}

const formatPrice = (x: bigint) => `${x / 10n ** BigInt(FEED_DECIMALS)}.${(x % 10n ** BigInt(FEED_DECIMALS)).toString().padStart(FEED_DECIMALS, "0").slice(0, 2)}`;

/**
 * The market table with rehearsal overrides applied: a JSON object of partial specs per symbol,
 * used to make a fork run expect a wrong feed description or pool on purpose and show the refusal.
 * Accepted only when the node is anvil, so an override can never shape a real deployment.
 */
export function applyRehearsalOverrides(markets: readonly MainnetMarketSpec[], overridesJson: string | undefined, clientVersion: string): readonly MainnetMarketSpec[] {
  if (!overridesJson) return markets;
  if (!clientVersion.toLowerCase().startsWith("anvil/")) throw new Error(`MAINNET_REHEARSAL_OVERRIDES is set but the node is ${JSON.stringify(clientVersion)}, not anvil: overrides are for fork rehearsals only`);
  const overrides = JSON.parse(overridesJson) as Record<string, Partial<MainnetMarketSpec>>;
  for (const symbol of Object.keys(overrides)) {
    if (!markets.some((m) => m.symbol === symbol)) throw new Error(`rehearsal override for unknown market ${symbol}`);
  }
  return markets.map((m) => ({ ...m, ...(overrides[m.symbol] ?? {}), symbol: m.symbol }));
}

/** Hosts whose URLs carry no secret: the public Robinhood Chain RPC and explorer, and a local node. */
export const PUBLIC_HOSTS: readonly string[] = [
  new URL(robinhoodMainnet.rpcUrls.default.http[0]).hostname,
  new URL(robinhoodMainnet.blockExplorers.default.url).hostname,
  "rpc.testnet.chain.robinhood.com",
  "localhost",
  "127.0.0.1",
];

const isPublicHost = (host: string) => PUBLIC_HOSTS.includes(host.toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, ""));

/** The parts of a configured URL that may hold a key: the whole URL, a non-public host, the path and query. */
export function secretParts(url: string | undefined): string[] {
  if (!url) return [];
  const parts = [url];
  try {
    const u = new URL(url);
    if (u.username || u.password) parts.push(`${u.username}:${u.password}`, u.username, u.password);
    if (!isPublicHost(u.host)) parts.push(u.host);
    const rest = `${u.pathname}${u.search}`;
    if (rest.length >= 8) parts.push(rest);
    // A key quoted on its own: each long path segment and query value.
    for (const piece of [...u.pathname.split("/"), ...[...u.searchParams.values()]]) if (piece.length >= 8) parts.push(piece);
    if (!isPublicHost(u.host)) for (const label of u.hostname.split(".")) if (label.length >= 16) parts.push(label);
  } catch {
    // not a URL, the whole string is the secret
  }
  const all = parts.filter((p) => p.length >= 6);
  return [...new Set([...all, ...all.map((p) => encodeURIComponent(p))])].sort((a, b) => b.length - a.length);
}

/**
 * Removes RPC secrets from `text`. First every configured secret (and its percent encoded form) is
 * replaced verbatim, then every http, https, ws or wss URL (any case) loses everything after the
 * scheme, user info and host included, unless its host is a known public one, which keeps the host
 * only. Viem errors quote the RPC URL and a provider URL holds its key in the host, path or user
 * info, so every error the deploy and the rehearsal print or store goes through this.
 */
export function redactUrls(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const part of secrets.flatMap((s) => secretParts(s))) out = out.split(part).join("<redacted>");
  return out.replace(/\b(https?|wss?):\/\/([^\s"'`<>()\[\]{},]*)/gi, (_, scheme: string, rest: string) => {
    const authority = rest.split(/[/?#]/)[0];
    if (!authority.includes("@") && isPublicHost(authority)) return rest.length > authority.length ? `${scheme}://${authority}/<redacted>` : `${scheme}://${authority}`;
    return `${scheme}://<redacted>`;
  });
}

/** The RPC host for a log line: a public host as is, any other as its last two labels. */
export function redactedHost(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return "<redacted>";
  }
  if (isPublicHost(host)) return host;
  if (/^[0-9.]+$/.test(host) || host.includes(":")) return "<redacted>";
  const labels = host.split(".");
  return labels.length <= 2 ? "<redacted>" : `<redacted>.${labels.slice(-2).join(".")}`;
}

/** Wei to ETH as a decimal string with `digits` fraction digits, rounded up. */
export function ethText(wei: bigint, digits = 6): string {
  const unit = 10n ** BigInt(18 - digits);
  const up = (wei + unit - 1n) / unit;
  const whole = up / 10n ** BigInt(digits);
  const frac = (up % 10n ** BigInt(digits)).toString().padStart(digits, "0");
  return `${whole}.${frac}`;
}

/** The deployment file, built only from chain reads. */
export function deploymentRecord(input: {
  chainId: number;
  escrow: Address;
  escrowBlock: bigint;
  deployer: Address;
  reads: EscrowReads;
  markets: readonly MainnetMarketSpec[];
  marketFacts: Record<string, { fee: number; feedDescription: string }>;
  transactions: { label: string; hash: Hex; block: string; gasUsed: string }[];
  readAt: { block: bigint; timestamp: bigint };
  handover: Handover;
  /** The admin the run was told to hand over to, never read from the owner slot. */
  admin: Address;
  /** "unfinished" while the deploy run is still sending, "complete" once the read-back passed. */
  status: "unfinished" | "complete";
  build?: { commit: string; bytecodeKeccak: Hex; deployedBytecodeKeccak: Hex };
  inFlight?: { label: string; hash: Hex; nonce: number };
}) {
  const r = input.reads;
  const markets: Record<string, unknown> = {};
  for (const spec of input.markets) {
    const m = r.markets[spec.symbol];
    markets[spec.symbol] = {
      symbol: spec.symbol,
      token: getAddress(spec.token),
      feed: m.config.feed,
      pool: m.config.pool,
      fee: input.marketFacts[spec.symbol]?.fee,
      stockIsToken0: m.config.tokenIsToken0,
      feedDescription: input.marketFacts[spec.symbol]?.feedDescription,
      config: {
        enabled: m.config.enabled,
        maxStaleness: m.config.maxStaleness,
        maxDeviationBps: m.config.maxDeviationBps,
        maxSlippageBps: m.config.maxSlippageBps,
        checkOraclePaused: m.config.checkOraclePaused,
      },
      caps: { sell: m.caps.sell, buy: m.caps.buy },
    };
  }
  return {
    network: "robinhood-mainnet",
    chainId: input.chainId,
    deployer: input.deployer,
    owner: r.owner,
    pendingOwner: r.pendingOwner,
    admin: input.admin,
    status: input.status,
    ownershipHandover: input.handover,
    agent: r.agent,
    usdg: r.usdg,
    escrow: input.escrow,
    escrowBlock: input.escrowBlock.toString(),
    changeDelay: r.changeDelay.toString(),
    escrowCodeMatchesBuild: r.codeMatchesBuild,
    multicall3: MULTICALL3,
    uniswapV3Factory: UNISWAP_V3_FACTORY,
    markets,
    ...(input.build ? { build: input.build } : {}),
    transactions: input.transactions,
    ...(input.inFlight ? { inFlight: input.inFlight } : {}),
    readAt: { block: input.readAt.block.toString(), timestamp: input.readAt.timestamp.toString() },
  };
}

/**
 * The record to write, with the `agentTee` section of the file on disk carried over. That section
 * belongs to `npm run tee` (NEAR network, agent contract, owner, CVM, measurements, order key), and
 * dropping it would make the NEAR tooling and the site sync refuse the file (audit M7-01).
 */
export function keepAgentTee(record: Record<string, unknown>, onDisk: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!onDisk || onDisk.agentTee === undefined || record.agentTee !== undefined) return record;
  return { ...record, agentTee: onDisk.agentTee };
}

/**
 * The deployment file written right after the deploy transaction is sent and before its receipt:
 * the predicted escrow address and the transaction, so a run that times out leaves a trace. It has
 * no escrowBlock and no markets, so nothing that parses a finished deployment accepts it.
 */
export function deployingRecord(input: {
  chainId: number;
  escrow: Address;
  deployer: Address;
  admin: Address;
  agent: Address;
  changeDelay: bigint;
  build?: { commit: string; bytecodeKeccak: Hex; deployedBytecodeKeccak: Hex };
  inFlight: { label: string; hash: Hex; nonce: number };
}) {
  return {
    network: "robinhood-mainnet",
    chainId: input.chainId,
    status: "deploying" as const,
    deployer: input.deployer,
    admin: input.admin,
    agent: input.agent,
    usdg: USDG,
    escrow: input.escrow,
    changeDelay: input.changeDelay.toString(),
    ...(input.build ? { build: input.build } : {}),
    transactions: [],
    inFlight: input.inFlight,
  };
}

