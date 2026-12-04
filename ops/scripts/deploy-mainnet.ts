// Mainnet deploy of the escrow on Robinhood Chain (chain 4663).
//   npm run mainnet -- check  --admin <address> --agent <address>   preflight and a full simulation, sends nothing
//   npm run mainnet -- deploy --admin <address> --agent <address> --allow-mainnet [--accept-proposed-caps]
//   npm run mainnet -- roles  --admin <address> --agent <address> [--write]   read-back, --write refreshes the file
//   npm run mainnet -- recover <escrow> --admin <address> --agent <address>   rebuild a lost file from the chain
// The deploy key comes from MAINNET_DEPLOYER_KEY_FILE (a path) or MAINNET_DEPLOYER_PRIVATE_KEY, never
// from the command line, and is never printed. The RPC is MAINNET_DEPLOY_RPC, else
// ROBINHOOD_MAINNET_RPC, else the public one. The result goes to MAINNET_DEPLOYMENT_FILE, else
// deployments/robinhood-mainnet.json, written only from chain reads.
//
// deploy sends, in order: the escrow (owned by the deployer, agent set, 48 hour change delay), per
// market setMarket and setCaps, then transferOwnership to the admin (Ownable2Step). The admin accepts
// later from the explorer, and until then roles reports the handover as pending. Every value is read
// back from the chain after the last transaction, and any mismatch fails the run.
//
// Every transaction is numbered from the pending nonce, and the run refuses while the deploy key has
// transactions in flight. Each hash is written to the file (as inFlight) before its receipt is
// awaited, and the file is rewritten after each receipt, with status "unfinished" until the final
// read-back passes. A run that stopped while waiting for the deploy receipt leaves a "deploying"
// file with the predicted address: rerun deploy and it picks the escrow up (--resume) or, when the
// transaction never landed, sends it again at the same nonce. If the file is lost, recover <escrow>
// checks the deploy key created that escrow and rebuilds the file from chain reads.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, formatUnits, getAddress, http, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { robinhoodMainnet } from "@veilstop/shared";

import { CHANGE_DELAY_SECONDS, MAINNET_MARKETS, type MainnetMarketSpec } from "../src/mainnet-config.ts";
import {
  applyRehearsalOverrides,
  assertBuildTraceable,
  assertCapsDecided,
  assertChain,
  assertChangeDelay,
  assertDeployAllowed,
  assertNoTxInFlight,
  assertRoles,
  assertSameIntent,
  buildFacts,
  creationNonce,
  deployingRecord,
  keepAgentTee,
  deploymentRecord,
  ethText,
  loadDeployerKey,
  marketProblems,
  parseArgs,
  plan,
  poolProblems,
  readbackProblems,
  redactedHost,
  redactUrls,
  type EscrowReads,
  type Expected,
  type Handover,
  type Options,
} from "../src/mainnet-deploy.ts";
import { actionData, ESCROW_ARTIFACT, escrowBuild, l1Gas, readEscrow, readMarket, simulate, type EscrowBuild } from "../src/mainnet-chain.ts";

const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) dotenv.config({ path: envFile, quiet: true });

/** Gas price can move between check and deploy, so the funding asked for is this many times the simulation. */
const HEADROOM = 3n;

const deploymentFile = process.env.MAINNET_DEPLOYMENT_FILE || fileURLToPath(new URL("../../deployments/robinhood-mainnet.json", import.meta.url));
const rpc = process.env.MAINNET_DEPLOY_RPC || process.env.ROBINHOOD_MAINNET_RPC || robinhoodMainnet.rpcUrls.default.http[0];
/** Configured RPC values, removed verbatim from every printed error. */
const rpcSecrets = [process.env.MAINNET_DEPLOY_RPC, process.env.ROBINHOOD_MAINNET_RPC, process.env.FORK_RPC];
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
type BuildFacts = ReturnType<typeof buildFacts>;

/** Ties the artifact in the gitignored contracts/out to a commit: refuses a dirty contracts/ tree or a stale artifact. */
function traceBuild(build: EscrowBuild): BuildFacts {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  const newest = (dir: string): number => {
    let max = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) max = Math.max(max, newest(path));
      else if (entry.name.endsWith(".sol")) max = Math.max(max, statSync(path).mtimeMs);
    }
    return max;
  };
  assertBuildTraceable({
    porcelain: git("status", "--porcelain", "--", "contracts"),
    artifactMtimeMs: statSync(ESCROW_ARTIFACT).mtimeMs,
    newestSourceMtimeMs: newest(join(repoRoot, "contracts", "src")),
  });
  return buildFacts(git("rev-parse", "HEAD").trim(), build.bytecode, build.deployedBytecode);
}

async function readFileJson(): Promise<Record<string, any> | undefined> {
  if (!existsSync(deploymentFile)) return undefined;
  return JSON.parse(await readFile(deploymentFile, "utf8"));
}

async function writeRecord(record: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(deploymentFile), { recursive: true });
  // `npm run tee -- --network mainnet` keeps its agentTee section in the same file (audit M7-01), so
  // every rewrite carries it over.
  const out = keepAgentTee(record, await readFileJson());
  await writeFile(deploymentFile, `${JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`, "utf8");
}

const sideText = (s: { maxOrder: bigint; maxOpen: bigint; minOrder: bigint }, decimals: number) =>
  `${formatUnits(s.minOrder, decimals)} to ${formatUnits(s.maxOrder, decimals)} per order, ${formatUnits(s.maxOpen, decimals)} open`;

function printReadback(reads: EscrowReads, expected: Expected, handover: Handover, problems: string[], escrow: Address) {
  console.log(`Escrow ${escrow}`);
  console.log(`  code matches the build: ${reads.codeMatchesBuild}`);
  console.log(`  owner ${reads.owner}, pending owner ${reads.pendingOwner}, handover ${handover}`);
  console.log(`  agent ${reads.agent}${reads.pendingAgent.readyAt === 0n ? "" : `, queued ${reads.pendingAgent.agent}`}`);
  console.log(`  change delay ${reads.changeDelay} s (${Number(reads.changeDelay) / 3600} h), paused ${reads.paused}, usdg ${reads.usdg}`);
  console.log(`  deployer ${expected.deployer}: ${reads.owner.toLowerCase() === expected.deployer.toLowerCase() ? "still owner until the admin accepts" : "no role"}`);
  for (const spec of expected.markets) {
    const m = reads.markets[spec.symbol];
    if (!m) continue;
    console.log(
      `  ${spec.symbol}: enabled ${m.config.enabled}, feed ${m.config.feed}, pool ${m.config.pool}, maxStaleness ${m.config.maxStaleness / 3600} h, band ${m.config.maxDeviationBps} bps, slippage limit ${m.config.maxSlippageBps} bps, oracle pause check ${m.config.checkOraclePaused}`,
    );
    console.log(`        sell ${sideText(m.caps.sell, 18)} ${spec.symbol}, buy ${sideText(m.caps.buy, 6)} USDG${spec.capsStatus === "proposal" ? " (caps are a proposal)" : ""}`);
  }
  if (handover === "pending") console.log(`Next: the admin ${expected.admin} calls acceptOwnership() on ${escrow} (${robinhoodMainnet.blockExplorers.default.url}/address/${escrow}?tab=write_contract).`);
  if (problems.length > 0) {
    console.error(`Read-back FAILED, ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
  } else {
    console.log(`Read-back OK (${handover === "accepted" ? "the admin owns the escrow, the deployer holds nothing" : "handover pending"}).`);
  }
}

async function preflight(client: PublicClient, markets: readonly MainnetMarketSpec[]) {
  const problems: string[] = [];
  const poolIssues: string[] = [];
  const facts: Record<string, { fee: number; feedDescription: string }> = {};
  const block = await client.getBlock();
  for (const spec of markets) {
    const r = await readMarket(client, spec);
    const p = marketProblems(spec, r);
    problems.push(...p);
    facts[spec.symbol] = { fee: r.poolFee, feedDescription: r.feedDescription };
    const price = Number(formatUnits(r.feedAnswer, 8));
    const ageSeconds = Number(block.timestamp) - Number(r.feedUpdatedAt);
    const moved = ((price - spec.sizedAtPrice) / spec.sizedAtPrice) * 100;
    console.log(
      `  ${spec.symbol}: ${p.length === 0 ? "ok" : "MISMATCH"}, "${r.feedDescription}" ${price} USD, ${(ageSeconds / 3600).toFixed(1)} h old (limit ${spec.maxStaleness / 3600} h), phase ${r.phaseId}, aggregator ${r.aggregator}, pool fee ${r.poolFee}, liquidity ${r.liquidity}, ${spec.symbol} is token${r.poolToken0.toLowerCase() === spec.token.toLowerCase() ? 0 : 1}`,
    );
    console.log(`        sell cap ${spec.sell.maxOrder} ${spec.symbol} is ${(price * Number(spec.sell.maxOrder)).toFixed(0)} USD per order, ${(price * Number(spec.sell.maxOpen)).toFixed(0)} USD open (sized at ${spec.sizedAtPrice}, price moved ${moved.toFixed(1)} percent)`);
    if (Math.abs(moved) > 25) console.warn(`        warning: ${spec.symbol} moved more than 25 percent since its caps were sized, review them`);
    if (p.length === 0) {
      const pool = poolProblems(spec, { liquidity: r.liquidity, sqrtPriceX96: r.sqrtPriceX96, feedAnswer: r.feedAnswer, feedAgeSeconds: ageSeconds });
      for (const w of pool.warnings) console.warn(`        warning: ${w}`);
      poolIssues.push(...pool.problems);
    }
  }
  return { problems, poolIssues, facts };
}

async function main(options: Options) {
  const client = createPublicClient({ chain: robinhoodMainnet, transport: http(rpc, { timeout: 60_000 }) }) as PublicClient;
  const [chainId, clientVersion] = await Promise.all([client.getChainId(), client.request({ method: "web3_clientVersion" }).catch(() => "unknown") as Promise<string>]);
  console.log(`RPC ${redactedHost(rpc)}, node ${clientVersion}, chain ${chainId}`);
  assertChain(chainId, options.command, options.allowMainnet);
  const markets = applyRehearsalOverrides(MAINNET_MARKETS, process.env.MAINNET_REHEARSAL_OVERRIDES, clientVersion);
  if (markets !== MAINNET_MARKETS) console.warn("REHEARSAL: market overrides from MAINNET_REHEARSAL_OVERRIDES are in force (anvil only)");
  const build = escrowBuild();
  const file = await readFileJson();

  if (options.command === "roles") return rolesCommand(client, options, markets, build, file, chainId);

  assertChangeDelay(chainId, options.changeDelay);
  if (options.changeDelay !== BigInt(CHANGE_DELAY_SECONDS)) console.warn(`warning: change delay ${options.changeDelay} s, the decided mainnet value is ${CHANGE_DELAY_SECONDS} s`);
  const key = loadDeployerKey(process.env, (path) => readFileSync(path, "utf8"));
  const account = key ? privateKeyToAccount(key) : undefined;
  if (options.command === "deploy" && !account) throw new Error("deploy needs MAINNET_DEPLOYER_KEY_FILE or MAINNET_DEPLOYER_PRIVATE_KEY");
  if (account && options.deployer && account.address.toLowerCase() !== options.deployer.toLowerCase()) throw new Error("--deployer differs from the configured deploy key's address");
  const deployer = account?.address ?? options.deployer ?? (options.command === "recover" && file?.deployer ? getAddress(file.deployer) : undefined);
  const roles = { deployer, admin: options.admin, agent: options.agent };
  assertRoles(roles);
  const expected: Expected = { ...roles, changeDelay: options.changeDelay, markets };

  if (options.command === "recover") return recoverCommand(client, options.recover!, expected, build, file, chainId);

  const buildInfo = traceBuild(build);
  console.log(`Build: commit ${buildInfo.commit}, creation code keccak ${buildInfo.bytecodeKeccak}`);
  const [agentCode, adminCode, balance, latestNonce, pendingNonce, gasPrice] = await Promise.all([
    client.getCode({ address: roles.agent }),
    client.getCode({ address: roles.admin }),
    client.getBalance({ address: roles.deployer }),
    client.getTransactionCount({ address: roles.deployer, blockTag: "latest" }),
    client.getTransactionCount({ address: roles.deployer, blockTag: "pending" }),
    client.getGasPrice(),
  ]);
  if ((agentCode ?? "0x") !== "0x") throw new Error(`the agent ${roles.agent} has contract code: the agent must be the TEE's derived EOA`);
  const nonce = assertNoTxInFlight(latestNonce, pendingNonce);
  console.log(`Deployer ${roles.deployer} (nonce ${nonce}, ${ethText(balance)} ETH), admin ${roles.admin} (${(adminCode ?? "0x") === "0x" ? "EOA" : "contract"}), agent ${roles.agent}, change delay ${options.changeDelay} s`);

  console.log("Markets:");
  const { problems, poolIssues, facts } = await preflight(client, markets);
  if (problems.length > 0) throw new Error(`the chain disagrees with the market config:\n  - ${problems.join("\n  - ")}`);
  if (poolIssues.length > 0) throw new Error(`a pool is not usable right now:\n  - ${poolIssues.join("\n  - ")}`);

  // An earlier run: resume only a half finished one, never redeploy.
  let escrow: Address | undefined;
  let escrowBlock: bigint | undefined;
  let mode: "fresh" | "resume" = "fresh";
  const transactions: { label: string; hash: Hex; block: string; gasUsed: string }[] = [];
  if (file?.escrow) {
    if (Number(file.chainId) !== chainId) throw new Error(`the deployment file is for chain ${file.chainId}`);
    assertSameIntent(file, roles);
    const hasCode = ((await client.getCode({ address: file.escrow })) ?? "0x") !== "0x";
    // The transaction the last run was waiting for, if any.
    const inFlight = file.inFlight?.hash ? await client.getTransactionReceipt({ hash: file.inFlight.hash }).catch(() => undefined) : undefined;
    let handover: Handover | "unknown" = "unknown";
    if (hasCode) {
      const reads = await readEscrow(client, file.escrow, BigInt(file.escrowBlock ?? inFlight?.blockNumber ?? 0), markets, build);
      handover = readbackProblems(expected, reads).handover;
    }
    const recordedDeploy = file.status === "deploying" && file.inFlight?.hash ? { hash: file.inFlight.hash as Hex, nonce: Number(file.inFlight.nonce), receipt: inFlight ? inFlight.status : ("missing" as const) } : undefined;
    mode = assertDeployAllowed({ fileEscrow: file.escrow, escrowHasCode: hasCode, handover, resume: options.resume, deployerNonce: nonce, recordedDeploy });
    if (mode === "resume") {
      escrow = getAddress(file.escrow);
      escrowBlock = BigInt(file.escrowBlock ?? (file.status === "deploying" ? inFlight?.blockNumber : undefined) ?? 0);
      if (Array.isArray(file.transactions)) transactions.push(...file.transactions);
      if (inFlight?.status === "success" && !transactions.some((t) => t.hash === inFlight.transactionHash)) {
        transactions.push({ label: String(file.inFlight.label), hash: inFlight.transactionHash, block: inFlight.blockNumber.toString(), gasUsed: inFlight.gasUsed.toString() });
      }
    } else {
      console.warn(`The recorded deploy transaction ${file.inFlight?.hash} never landed and nonce ${nonce} is still free: deploying again at the same nonce and address.`);
    }
  } else if (options.command === "deploy") {
    mode = assertDeployAllowed({ escrowHasCode: false, handover: "unknown", resume: options.resume, deployerNonce: nonce });
  }

  let state = {};
  if (escrow) {
    const reads = await readEscrow(client, escrow, escrowBlock ?? 0n, markets, build);
    state = { escrow: { owner: reads.owner, pendingOwner: reads.pendingOwner, markets: reads.markets } };
  }
  const actions = plan(expected, state);
  const ctx = { build, deployer: roles.deployer, agent: roles.agent, admin: roles.admin, changeDelay: options.changeDelay, markets, escrow, escrowBlock, nonce };
  const sim = await simulate(client, actions, ctx);
  if (sim.failures.length > 0) throw new Error(`simulation failed:\n  - ${sim.failures.join("\n  - ")}`);
  const simCheck = readbackProblems(expected, sim.reads);
  const totalGas = sim.gas.reduce((sum, g) => sum + g.gasUsed, 0n);
  const deployL1 = actions[0]?.kind === "deploy" ? await l1Gas(client, zeroAddress, true, actionData(actions[0], ctx).data) : undefined;
  const need = (totalGas + (deployL1 ?? 0n)) * gasPrice * HEADROOM;
  console.log(`Simulation (${mode}), escrow at ${sim.escrow}:`);
  for (const g of sim.gas) console.log(`  ${g.label}: ${g.gasUsed} gas`);
  console.log(`  total ${totalGas} gas${deployL1 === undefined ? ", L1 component not available on this node" : `, plus ${deployL1} L1 gas for the deploy`}, at ${formatUnits(gasPrice, 9)} gwei that is ${ethText(totalGas * gasPrice)} ETH, fund ${ethText(need)} ETH (${HEADROOM}x)`);
  printReadback(sim.reads, expected, simCheck.handover, simCheck.problems, sim.escrow);
  if (simCheck.problems.length > 0 || simCheck.handover !== "pending") throw new Error("the simulated end state is not the intended one");
  const short = balance < need;
  if (short) console.warn(`warning: the deployer holds ${ethText(balance)} ETH, fund it with at least ${ethText(need)} ETH before deploy`);
  const proposed = markets.filter((m) => m.capsStatus === "proposal").map((m) => m.symbol);

  if (options.command === "check") {
    if (proposed.length > 0 && !options.acceptProposedCaps) console.warn(`warning: the caps of ${proposed.join(", ")} are a proposal, deploy refuses them without --accept-proposed-caps`);
    console.log("check passed, nothing was sent.");
    return;
  }
  assertCapsDecided(markets, options.acceptProposedCaps);
  if (short) throw new Error(`the deployer holds ${ethText(balance)} ETH, the run needs ${ethText(need)} ETH`);

  // Broadcast. Each transaction takes the next nonce explicitly, so a retry can only replace it.
  const wallet = createWalletClient({ account: account!, chain: robinhoodMainnet, transport: http(rpc, { timeout: 60_000 }) });
  let nextNonce = nonce;
  let record: Record<string, unknown> | undefined = mode === "resume" ? { ...file } : undefined;
  const snapshot = async (handoverNow: Handover, status: "unfinished" | "complete") => {
    const reads = await readEscrow(client, escrow!, escrowBlock!, markets, build);
    const block = await client.getBlock();
    return deploymentRecord({ chainId, escrow: escrow!, escrowBlock: escrowBlock!, deployer: roles.deployer, admin: roles.admin, status, build: buildInfo, reads, markets, marketFacts: facts, transactions, readAt: { block: block.number, timestamp: block.timestamp }, handover: handoverNow === "none" ? readbackProblems(expected, reads).handover : handoverNow });
  };
  for (const action of actions) {
    const { create, data, label } = actionData(action, ctx);
    if (!create) await client.call({ account: account!, to: escrow!, data });
    const txNonce = nextNonce++;
    const hash = create ? await wallet.sendTransaction({ data, nonce: txNonce }) : await wallet.sendTransaction({ to: escrow!, data, nonce: txNonce });
    console.log(`  ${label}: sent ${hash} at nonce ${txNonce}, waiting for the receipt`);
    const inFlight = { label, hash, nonce: txNonce };
    record = create
      ? deployingRecord({ chainId, escrow: sim.escrow, deployer: roles.deployer, admin: roles.admin, agent: roles.agent, changeDelay: options.changeDelay, build: buildInfo, inFlight })
      : { ...record, inFlight };
    await writeRecord(record);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
    transactions.push({ label, hash, block: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString() });
    console.log(`  ${label}: confirmed in block ${receipt.blockNumber} (${receipt.gasUsed} gas)`);
    if (create) {
      if (!receipt.contractAddress || receipt.contractAddress.toLowerCase() !== sim.escrow.toLowerCase()) throw new Error(`the escrow landed at ${receipt.contractAddress}, the simulation said ${sim.escrow}`);
      escrow = getAddress(receipt.contractAddress);
      escrowBlock = receipt.blockNumber;
      ctx.escrow = escrow;
      ctx.escrowBlock = escrowBlock;
    }
    record = await snapshot("none", "unfinished");
    await writeRecord(record);
  }
  if (!escrow || escrowBlock === undefined) throw new Error("no escrow");

  const reads = await readEscrow(client, escrow, escrowBlock, markets, build);
  const { problems: after, handover } = readbackProblems(expected, reads);
  if (!reads.logsRead) after.push("the MarketUpdated scan failed, the market set is unproven");
  const done = after.length === 0 && handover === "pending";
  await writeRecord(await snapshot(handover, done ? "complete" : "unfinished"));
  console.log(`Deployment written to ${deploymentFile}${done ? "" : " (status unfinished)"}`);
  printReadback(reads, expected, handover, after, escrow);
  const left = await client.getBalance({ address: roles.deployer });
  console.log(`The deployer keeps ${ethText(left)} ETH. Sweep it and retire the key after the admin accepts.`);
  if (!done) process.exit(1);
}

async function rolesCommand(client: PublicClient, options: Options, markets: readonly MainnetMarketSpec[], build: EscrowBuild, file: Record<string, any> | undefined, chainId: number) {
  if (!file?.escrow) throw new Error(`no deployment in ${deploymentFile}`);
  if (Number(file.chainId) !== chainId) throw new Error(`the deployment file is for chain ${file.chainId}, the RPC answers ${chainId}`);
  // The intended roles come from the command line, never from the file or the chain, so a deploy
  // key that still owns the escrow cannot pass as the admin.
  const roles = { deployer: file.deployer ? getAddress(file.deployer) : undefined, admin: options.admin, agent: options.agent };
  assertRoles(roles);
  const escrow = getAddress(file.escrow);
  if (((await client.getCode({ address: escrow })) ?? "0x") === "0x") throw new Error(`no code at escrow ${escrow}`);
  const expected: Expected = { ...roles, changeDelay: options.changeDelay, markets };
  const recordProblems: string[] = [];
  for (const role of ["admin", "agent"] as const) {
    if (file[role] && file[role].toLowerCase() !== roles[role].toLowerCase()) recordProblems.push(`the deployment file names ${role} ${file[role]}, the command line ${roles[role]}`);
  }
  if (file.status !== "complete" && !options.write) recordProblems.push(`the deployment file has status ${JSON.stringify(file.status ?? "none")}: finish it with deploy --resume, or rewrite it with roles --write`);
  const escrowBlock = BigInt(file.escrowBlock ?? 0);
  console.log("Markets:");
  const { problems: marketIssues, poolIssues, facts } = await preflight(client, markets);
  for (const w of poolIssues) console.warn(`warning: ${w}`);
  const reads = await readEscrow(client, escrow, escrowBlock, markets, build);
  const { problems, handover } = readbackProblems(expected, reads);
  problems.unshift(...marketIssues, ...recordProblems);
  if (!reads.logsRead) problems.push("the MarketUpdated scan failed, the market set is unproven");
  printReadback(reads, expected, handover, problems, escrow);
  if (options.write) {
    const block = await client.getBlock();
    const status = problems.length === 0 && handover !== "none" ? "complete" : "unfinished";
    await writeRecord(deploymentRecord({ chainId, escrow, escrowBlock, deployer: roles.deployer, admin: roles.admin, status, build: file.build, reads, markets, marketFacts: facts, transactions: file.transactions ?? [], readAt: { block: block.number, timestamp: block.timestamp }, handover }));
    console.log(`Deployment rewritten from chain reads to ${deploymentFile} (status ${status})`);
  }
  if (problems.length > 0) process.exit(1);
}

/** The first block where `escrow` has code, by binary search. 0 when the node cannot read old state. */
async function creationBlock(client: PublicClient, escrow: Address): Promise<bigint> {
  try {
    let lo = 0n;
    let hi = await client.getBlockNumber();
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (((await client.getCode({ address: escrow, blockNumber: mid })) ?? "0x") !== "0x") hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  } catch {
    console.warn("warning: the node cannot read old state, the escrow block is recorded as 0");
    return 0n;
  }
}

/**
 * Rebuilds the deployment file for an escrow from chain reads: for a file lost or left as
 * "deploying" by a run that stopped. Refuses an escrow the deploy key did not create, and a file
 * that names another escrow. The transaction list starts empty, the explorer holds the history.
 */
async function recoverCommand(client: PublicClient, escrowArg: Address, expected: Expected, build: EscrowBuild, file: Record<string, any> | undefined, chainId: number) {
  const escrow = getAddress(escrowArg);
  if (file?.escrow && file.escrow.toLowerCase() !== escrow.toLowerCase() && file.status !== "deploying") throw new Error(`${deploymentFile} already names escrow ${file.escrow}: move it away first`);
  if (((await client.getCode({ address: escrow })) ?? "0x") === "0x") throw new Error(`no code at ${escrow} on chain ${chainId}`);
  const latest = await client.getTransactionCount({ address: expected.deployer, blockTag: "latest" });
  const created = creationNonce(expected.deployer, escrow, latest);
  if (created === undefined) throw new Error(`${escrow} was not created by the deployer ${expected.deployer} at any of its ${latest} confirmed nonces`);
  const escrowBlock = await creationBlock(client, escrow);
  let buildInfo: BuildFacts | undefined;
  try {
    buildInfo = traceBuild(build);
  } catch (error) {
    console.warn(`warning: the build is not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log("Markets:");
  const { problems: marketIssues, facts } = await preflight(client, expected.markets);
  const reads = await readEscrow(client, escrow, escrowBlock, expected.markets, build);
  const { problems, handover } = readbackProblems(expected, reads);
  problems.unshift(...marketIssues);
  if (!reads.logsRead) problems.push("the MarketUpdated scan failed, the market set is unproven");
  const status = problems.length === 0 && handover !== "none" ? "complete" : "unfinished";
  const block = await client.getBlock();
  await writeRecord(deploymentRecord({ chainId, escrow, escrowBlock, deployer: expected.deployer, admin: expected.admin, status, build: buildInfo, reads, markets: expected.markets, marketFacts: facts, transactions: [], readAt: { block: block.number, timestamp: block.timestamp }, handover }));
  console.log(`Recovered escrow ${escrow} (created at deployer nonce ${created}, block ${escrowBlock}), written to ${deploymentFile} with status ${status}`);
  printReadback(reads, expected, handover, problems, escrow);
  if (status !== "complete") console.log("Finish the setup with deploy --resume, then check with roles.");
}

try {
  await main(parseArgs(process.argv.slice(2)));
} catch (error) {
  // Redacted: a viem error quotes the RPC URL, and a provider URL holds its key.
  console.error(`REFUSED: ${redactUrls(error instanceof Error ? error.message : String(error), rpcSecrets)}`);
  process.exit(1);
}
