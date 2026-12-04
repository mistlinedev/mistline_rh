// Full rehearsal of the mainnet deploy on an anvil fork of Robinhood Chain mainnet.
//   anvil --fork-url <ROBINHOOD_MAINNET_RPC> --port 8547        (in another terminal, never a real node)
//   npm run mainnet:rehearse
// It refuses to run unless the node answers anvil and chain 4663. With a throwaway deploy key, admin
// and agent it runs every refusal of `npm run mainnet` on purpose, then check, deploy and roles, the
// admin's acceptOwnership, one sell and one buy order per market filled through the real feeds and
// pools by impersonating the agent, and a gas budget from the receipts at the live mainnet gas price
// (read only from ROBINHOOD_MAINNET_RPC). The deployment file and the key live in a temporary
// directory, never in deployments/. Set ETH_USD to price the budget in dollars.
import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, parseEventLogs, parseUnits, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { KIND_BUY_LIMIT, KIND_STOP_LOSS, robinhoodMainnet, veilstopEscrowAbi } from "@veilstop/shared";

import { MAINNET_MARKETS, USDG } from "../src/mainnet-config.ts";
import { ethText, redactedHost, redactUrls, secretParts } from "../src/mainnet-deploy.ts";
import { feedAbi } from "../src/mainnet-chain.ts";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
const FORK_RPC = process.env.FORK_RPC || "http://127.0.0.1:8547";
const liveRpc = process.env.ROBINHOOD_MAINNET_RPC || robinhoodMainnet.rpcUrls.default.http[0];
/** Configured RPC values: removed from everything printed or stored. */
const rpcValues = [FORK_RPC, liveRpc, process.env.MAINNET_DEPLOY_RPC];
const redact = (text: string) => redactUrls(text, rpcValues);
/** The secret parts of the RPC URLs (key, host, path), checked against every output. A public URL has none. */
const rpcSecrets = rpcValues.flatMap((url) => (url && redactUrls(url) !== url ? secretParts(url) : []));
// A viem error quotes the RPC URL and a provider URL holds its key, so nothing leaves unredacted.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    console.error(`REHEARSAL STOPPED: ${redact(error instanceof Error ? error.message : String(error))}`);
    process.exit(1);
  });
}
// Our own output goes through the redaction too, and the raw text is kept for the leak check.
const ownRaw: string[] = [];
for (const level of ["log", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    ownRaw.push(line);
    original(redact(line));
  };
}
const client = createPublicClient({ chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) }) as PublicClient;
const rpc = (method: string, params: unknown[]) => client.request({ method: method as never, params: params as never });

const version = String(await rpc("web3_clientVersion", []));
const chainId = await client.getChainId();
if (!version.startsWith("anvil/") || chainId !== 4663) {
  console.error(`REFUSED: ${redactedHost(FORK_RPC)} answers ${version} on chain ${chainId}, the rehearsal runs only on an anvil fork of chain 4663`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "mistline-rehearsal-"));
const keyFile = join(work, "deployer.key");
const deploymentFile = join(work, "robinhood-mainnet.json");
const deployerKey = generatePrivateKey();
writeFileSync(keyFile, `${deployerKey}\n`, { mode: 0o600 });
const deployer = privateKeyToAccount(deployerKey);
const admin = privateKeyToAccount(generatePrivateKey()).address;
const agent = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const ETH = 10n ** 18n;
for (const a of [deployer.address, admin, agent]) await rpc("anvil_setBalance", [a, toHex(ETH)]);
console.log(`Fork ${version} at block ${await client.getBlockNumber()}, work dir ${work}`);
console.log(`Throwaway deployer ${deployer.address}, admin ${admin}, agent ${agent}`);

const results: { step: string; ok: boolean; detail: string }[] = [];
/** True when `text` holds the throwaway deploy key or a secret part of an RPC URL. */
const leaks = (text: string) => text.toLowerCase().includes(deployerKey.slice(2).toLowerCase()) || rpcSecrets.some((s) => text.includes(s));
let logIndex = 0;

/** Runs `npm run mainnet` against the fork. `expect` is "ok" for exit 0, or the refusal it must print. */
function mainnet(step: string, args: string[], expect: "ok" | RegExp, env: Record<string, string> = {}): string {
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/deploy-mainnet.ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: { ...process.env, MAINNET_DEPLOYER_PRIVATE_KEY: "", MAINNET_DEPLOY_RPC: FORK_RPC, MAINNET_DEPLOYER_KEY_FILE: keyFile, MAINNET_DEPLOYMENT_FILE: deploymentFile, MAINNET_REHEARSAL_OVERRIDES: "", ...env },
  });
  const out = `${child.stdout}${child.stderr}`;
  writeFileSync(join(work, `${String(++logIndex).padStart(2, "0")}-${step.replace(/[^a-z0-9]+/gi, "-")}.log`), out);
  // The deployment file path is not a secret, but a provider host label such as "robinhood-mainnet"
  // matches its file name, so the path is left out of the leak check.
  const leaked = leaks(out.split(deploymentFile).join(""));
  // The refusal line, plus the first listed reason when the line only introduces a list.
  const lines = out.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith("REFUSED") || l.startsWith("Read-back FAILED"));
  const refusal = at === -1 ? "" : lines[at].endsWith(":") ? `${lines[at]} ${lines[at + 1]?.trim() ?? ""}` : lines[at];
  const ok = !leaked && (expect === "ok" ? child.status === 0 : child.status !== 0 && expect.test(out));
  const detail = leaked ? "THE KEY APPEARED IN THE OUTPUT" : expect === "ok" ? `exit ${child.status}` : `exit ${child.status}, ${refusal.slice(0, 220) || out.trim().split("\n").slice(-3).join(" | ").slice(0, 220)}`;
  results.push({ step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${step}: ${detail}`);
  return out;
}

const team = ["--admin", admin, "--agent", agent];
const acceptCaps = ["--accept-proposed-caps"];
const tsla = MAINNET_MARKETS.find((m) => m.symbol === "TSLA")!;
const nvda = MAINNET_MARKETS.find((m) => m.symbol === "NVDA")!;

console.log("\n1. Refusals before any deploy");
await rpc("anvil_setChainId", [46630]);
mainnet("wrong chain (check)", ["check", ...team], /wrong chain: the RPC answers chain 46630/);
mainnet("wrong chain (deploy)", ["deploy", ...team, "--allow-mainnet"], /wrong chain: the RPC answers chain 46630/);
await rpc("anvil_setChainId", [4663]);
mainnet("mainnet deploy without --allow-mainnet", ["deploy", ...team], /deploy broadcasts only with --allow-mainnet/);
mainnet("short change delay 600 s", ["deploy", ...team, "--allow-mainnet", "--change-delay", "600"], /below the mainnet floor/);
mainnet("short change delay 86399 s", ["check", ...team, "--change-delay", "86399"], /below the mainnet floor/);
mainnet("feed description mismatch (NVDA feed listed for TSLA)", ["deploy", ...team, "--allow-mainnet"], /TSLA: feed description is "RHNVDA \/ USD", expected "RHTSLA \/ USD"/, {
  MAINNET_REHEARSAL_OVERRIDES: JSON.stringify({ TSLA: { feed: nvda.feed } }),
});
mainnet("feed description mismatch (expected text changed)", ["check", ...team], /feed description is "RHTSLA \/ USD", expected "RHTSLA \/ EUR"/, {
  MAINNET_REHEARSAL_OVERRIDES: JSON.stringify({ TSLA: { feedDescription: "RHTSLA / EUR" } }),
});
mainnet("pool without the token (NVDA pool listed for TSLA)", ["deploy", ...team, "--allow-mainnet"], /TSLA: pool .* pairs .* not TSLA and USDG/, {
  MAINNET_REHEARSAL_OVERRIDES: JSON.stringify({ TSLA: { pool: nvda.pool } }),
});
mainnet("pool fee mismatch", ["check", ...team], /TSLA: pool fee is 3000, expected 500/, { MAINNET_REHEARSAL_OVERRIDES: JSON.stringify({ TSLA: { fee: 500 } }) });
mainnet("agent role on the deployer", ["deploy", "--admin", admin, "--agent", deployer.address, "--allow-mainnet"], /the agent is the deployer/);
mainnet("ownership left on the deployer (admin = deployer)", ["deploy", "--admin", deployer.address, "--agent", agent, "--allow-mainnet"], /the admin is the deployer/);
mainnet("admin and agent the same address", ["check", "--admin", admin, "--agent", admin], /the admin and the agent are the same address/);
mainnet("agent is a contract (USDG as the agent)", ["check", "--admin", admin, "--agent", USDG], /has contract code: the agent must be the TEE's derived EOA/);
mainnet("deploy with no deploy key", ["deploy", ...team, "--allow-mainnet"], /deploy needs MAINNET_DEPLOYER_KEY_FILE or MAINNET_DEPLOYER_PRIVATE_KEY/, { MAINNET_DEPLOYER_KEY_FILE: "" });
mainnet("private key on the command line", ["deploy", ...team, "--allow-mainnet", deployerKey], /looks like a private key/);
mainnet("resume with no deployment", ["deploy", ...team, "--allow-mainnet", "--resume"], /--resume needs a deployment file/);
mainnet("roles with no deployment", ["roles", ...team], /no deployment in/);

console.log("\n2. check, deploy, roles");
mainnet("check", ["check", ...team], "ok");
mainnet("deploy with proposed caps and no --accept-proposed-caps", ["deploy", ...team, "--allow-mainnet"], /caps of .* are still a proposal/);
mainnet("deploy", ["deploy", ...team, "--allow-mainnet", ...acceptCaps], "ok");
const file = JSON.parse(readFileSync(deploymentFile, "utf8"));
const escrow = file.escrow as Address;
mainnet("roles right after deploy (handover pending)", ["roles", ...team], "ok");
mainnet("roles without --admin", ["roles", "--agent", agent], /--admin is required/);
mainnet("roles with the deployer as the expected admin", ["roles", "--admin", deployer.address, "--agent", agent], /the admin is the deployer/);

console.log("\n3. Refusals on the existing deployment");
mainnet("rerun deploy on the existing deployment", ["deploy", ...team, "--allow-mainnet"], /existing deployment: escrow .* handed over \(pending\)/);
mainnet("rerun deploy with --resume on a finished deployment", ["deploy", ...team, "--allow-mainnet", "--resume"], /existing deployment/);
renameSync(deploymentFile, `${deploymentFile}.moved`);
mainnet("rerun deploy with the deployment file missing", ["deploy", ...team, "--allow-mainnet"], /deploy key has already sent 12 transaction/);
renameSync(`${deploymentFile}.moved`, deploymentFile);

const deployerWallet = createWalletClient({ account: deployer, chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) });
async function send(hash: Promise<Hex>, label: string) {
  const receipt = await client.waitForTransactionReceipt({ hash: await hash });
  if (receipt.status !== "success") throw new Error(`${label} reverted`);
  return receipt;
}
await send(deployerWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "transferOwnership", args: [stranger] }), "transferOwnership to a stranger");
mainnet("roles with ownership pending to another address than the admin", ["roles", ...team], /pending owner is 0x[0-9a-fA-F]+, not the admin/);
await send(deployerWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "transferOwnership", args: [deployer.address] }), "transferOwnership to the deployer");
mainnet("roles with the deployer as pending owner", ["roles", ...team], /the deployer is the pending owner/);
await send(deployerWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "queueAgent", args: [deployer.address] }), "queueAgent deployer");
await send(deployerWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "transferOwnership", args: [admin] }), "transferOwnership back to the admin");
mainnet("roles with an agent change to the deployer queued", ["roles", ...team], /an agent change to 0x[0-9a-fA-F]+ is queued/);
await send(deployerWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "cancelAgentChange" }), "cancelAgentChange");
mainnet("roles after the fixes (handover pending)", ["roles", ...team], "ok");

console.log("\n4. The admin accepts ownership from its wallet");
await rpc("anvil_impersonateAccount", [admin]);
const adminWallet = createWalletClient({ account: admin, chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) });
const accept = await send(adminWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "acceptOwnership" }), "acceptOwnership");
await rpc("anvil_stopImpersonatingAccount", [admin]);
const acceptedOut = mainnet("roles after acceptOwnership (handover accepted)", ["roles", ...team, "--write"], "ok");
if (!/the admin owns the escrow, the deployer holds nothing/.test(acceptedOut)) results.push({ step: "deployer holds nothing", ok: false, detail: "read-back did not confirm" });
mainnet("deploy --resume after the handover", ["deploy", ...team, "--allow-mainnet", "--resume", ...acceptCaps], /existing deployment: .* \(accepted\)/);

console.log("\n5. One sell and one buy order per market, filled by the impersonated agent");
const userAccount = privateKeyToAccount(generatePrivateKey());
const user = userAccount.address;
await rpc("anvil_setBalance", [user, toHex(ETH)]);
const userWallet = createWalletClient({ account: userAccount, chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) });
const agentWallet = createWalletClient({ account: agent, chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) });
/** Moves `amount` of `token` to the user from `holder` (the market's pool) by impersonation. Fork only. */
async function fund(token: Address, holder: Address, amount: bigint) {
  await rpc("anvil_impersonateAccount", [holder]);
  await rpc("anvil_setBalance", [holder, toHex(ETH)]);
  const w = createWalletClient({ account: holder, chain: robinhoodMainnet, transport: http(FORK_RPC, { timeout: 120_000 }) });
  await send(w.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [user, amount] }), "fund");
  await rpc("anvil_stopImpersonatingAccount", [holder]);
}
const fills: { symbol: string; side: string; amount: string; out: string; minOut: string; createGas: bigint; executeGas: bigint; feed: string; pool: string }[] = [];
await rpc("anvil_impersonateAccount", [agent]);
for (const m of MAINNET_MARKETS) {
  for (const side of ["sell", "buy"] as const) {
    const step = `${m.symbol} ${side} order filled through the real pool`;
    try {
      const buy = side === "buy";
      const amount = buy ? parseUnits("50", 6) : parseUnits(m.sell.minOrder, 18) * 10n;
      const asset = buy ? USDG : m.token;
      await fund(asset, m.pool, amount);
      const [, answer] = await client.readContract({ address: m.feed, abi: feedAbi, functionName: "latestRoundData" });
      // Trigger at the current feed price: a stop-loss and a buy limit both fire at or below it.
      const params = { kind: buy ? KIND_BUY_LIMIT : KIND_STOP_LOSS, triggerPrice: answer, slippageBps: 100, trailBps: 0 };
      const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
      const now = (await client.getBlock()).timestamp;
      const expiry = now + 86_400n;
      const commitment = await client.readContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "computeCommitment", args: [user, m.token, amount, expiry, params, salt] });
      await send(userWallet.writeContract({ address: asset, abi: erc20Abi, functionName: "approve", args: [escrow, amount] }), "approve");
      const created = await send(
        buy
          ? userWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "createBuyOrder", args: [m.token, amount, commitment, expiry] })
          : userWallet.writeContract({ address: escrow, abi: veilstopEscrowAbi, functionName: "createOrder", args: [m.token, amount, commitment, expiry] }),
        "create",
      );
      const [ev] = parseEventLogs({ abi: veilstopEscrowAbi, eventName: "OrderCreated", logs: created.logs });
      const orderId = ev.args.orderId;
      const outToken = buy ? m.token : USDG;
      const before = await client.readContract({ address: outToken, abi: erc20Abi, functionName: "balanceOf", args: [user] });
      // Simulated first, so a refusal names the escrow error (for example SlippageExceeded).
      const { request } = await client.simulateContract({ account: agent, address: escrow, abi: veilstopEscrowAbi, functionName: "execute", args: [orderId, params, salt] }).catch((e: Error) => {
        throw new Error(redact(`execute refused: ${(e as { shortMessage?: string }).shortMessage ?? e.message}`).replace(/\s+/g, " "));
      });
      const executed = await send(agentWallet.writeContract(request), "execute");
      const after = await client.readContract({ address: outToken, abi: erc20Abi, functionName: "balanceOf", args: [user] });
      const [done] = parseEventLogs({ abi: veilstopEscrowAbi, eventName: "OrderExecuted", logs: executed.logs });
      const report = done.args.report;
      const outDecimals = buy ? 18 : 6;
      if (after - before !== report.amountOut || report.amountOut < report.minOut) throw new Error("output check failed");
      fills.push({
        symbol: m.symbol,
        side,
        amount: buy ? `${formatUnits(amount, 6)} USDG` : `${formatUnits(amount, 18)} ${m.symbol}`,
        out: formatUnits(report.amountOut, outDecimals),
        minOut: formatUnits(report.minOut, outDecimals),
        createGas: created.gasUsed,
        executeGas: executed.gasUsed,
        feed: formatUnits(report.feedPrice, 8),
        pool: formatUnits(report.poolPrice, 8),
      });
      const f = fills.at(-1)!;
      results.push({ step, ok: true, detail: `order ${orderId}, ${f.amount} gave ${f.out} (minOut ${f.minOut}), feed ${f.feed}, pool ${f.pool}, gas create ${f.createGas} execute ${f.executeGas}` });
      console.log(`PASS ${step}: ${results.at(-1)!.detail}`);
    } catch (error) {
      results.push({ step, ok: false, detail: redact(String(error)).split("\n")[0].slice(0, 300) });
      console.log(`FAIL ${step}: ${results.at(-1)!.detail}`);
    }
  }
}
await rpc("anvil_stopImpersonatingAccount", [agent]);

console.log("\n6. Gas budget from the fork receipts at the live mainnet gas price");
const live = createPublicClient({ chain: robinhoodMainnet, transport: http(liveRpc, { timeout: 60_000 }) });
const [liveGasPrice, liveChain] = await Promise.all([live.getGasPrice(), live.getChainId()]);
if (liveChain !== 4663) throw new Error("ROBINHOOD_MAINNET_RPC is not chain 4663");
const ethUsd = process.env.ETH_USD ? Number(process.env.ETH_USD) : undefined;
const deployTxs = JSON.parse(readFileSync(deploymentFile, "utf8")).transactions as { label: string; gasUsed: string }[];
const deployGas = deployTxs.reduce((s, t) => s + BigInt(t.gasUsed), 0n);
const maxFill = fills.reduce((s, f) => (f.executeGas > s ? f.executeGas : s), 0n);
const maxCreate = fills.reduce((s, f) => (f.createGas > s ? f.createGas : s), 0n);
const usd = (wei: bigint) => (ethUsd ? ` (${((Number(wei) / 1e18) * ethUsd).toFixed(2)} USD)` : "");
const HEADROOM = 3n;
const budget = {
  gasPriceGwei: formatUnits(liveGasPrice, 9),
  deployTransactions: deployTxs.length,
  deployGas: deployGas.toString(),
  deployEth: ethText(deployGas * liveGasPrice, 8),
  deployerFundingEth: ethText(deployGas * liveGasPrice * HEADROOM, 6),
  acceptGas: accept.gasUsed.toString(),
  adminFundingEth: ethText(accept.gasUsed * liveGasPrice * 10n, 8),
  maxFillGas: maxFill.toString(),
  fillEth: ethText(maxFill * liveGasPrice, 9),
  agentFundingEthFor1000Fills: ethText(maxFill * liveGasPrice * 1000n * HEADROOM, 6),
  maxCreateGas: maxCreate.toString(),
  ethUsd,
};
console.log("Funding block:");
console.log(`  Gas price ${budget.gasPriceGwei} gwei (live mainnet read), ETH ${ethUsd ?? "price not given"} USD`);
console.log(`  Deployer: ${deployTxs.length} transactions, ${deployGas} gas = ${budget.deployEth} ETH${usd(deployGas * liveGasPrice)}, fund ${budget.deployerFundingEth} ETH${usd(deployGas * liveGasPrice * HEADROOM)} (3x)`);
console.log(`  Admin: acceptOwnership ${accept.gasUsed} gas, fund ${budget.adminFundingEth} ETH${usd(accept.gasUsed * liveGasPrice * 10n)} (10x, also covers a pause)`);
console.log(`  Agent: a fill up to ${maxFill} gas = ${budget.fillEth} ETH, fund ${budget.agentFundingEthFor1000Fills} ETH${usd(maxFill * liveGasPrice * 3000n)} for 1,000 fills at 3x`);
console.log(`  Users: an order create up to ${maxCreate} gas`);

rmSync(keyFile, { force: true });
if (ownRaw.some(leaks)) results.push({ step: "own output has no secret", ok: false, detail: "a printed line held the key or an RPC secret (printed redacted)" });
const blockAtEnd = await client.getBlockNumber();
const summaryOf = () => `${JSON.stringify({ fork: { version, block: String(blockAtEnd) }, escrow, admin, agent, deployer: deployer.address, results, fills, budget }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;
if (leaks(summaryOf())) results.push({ step: "summary.json has no secret", ok: false, detail: "the summary held the key or an RPC secret (written redacted)" });
writeFileSync(join(work, "summary.json"), redact(summaryOf()));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} steps as expected. Logs and summary in ${work} (the throwaway key file is deleted).`);
if (failed.length > 0) process.exit(1);
