import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeDeployData, decodeFunctionData, getAddress, getContractAddress, keccak256, parseUnits, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { parseDeployment, veilstopEscrowAbi } from "@veilstop/shared";

import {
  CHANGE_DELAY_SECONDS,
  MAINNET_MARKETS,
  MAX_CHANGE_DELAY_SECONDS,
  MIN_CHANGE_DELAY_SECONDS,
  USDG,
  type MainnetMarketSpec,
} from "../src/mainnet-config.ts";
import {
  applyRehearsalOverrides,
  assertBuildTraceable,
  assertCapsDecided,
  assertNoTxInFlight,
  assertSameIntent,
  buildFacts,
  creationNonce,
  deployingRecord,
  poolPriceUsd,
  poolProblems,
  redactedHost,
  redactUrls,
  assertChain,
  assertChangeDelay,
  assertDeployAllowed,
  assertRoles,
  capsUnits,
  codeMatches,
  deploymentRecord,
  ethText,
  loadDeployerKey,
  marketInput,
  marketProblems,
  parseArgs,
  plan,
  readbackProblems,
  type ChainMarket,
  type EscrowReads,
  type Expected,
  type MarketReads,
} from "../src/mainnet-deploy.ts";
import { actionData, type EscrowBuild } from "../src/mainnet-chain.ts";

const DEPLOYER = getAddress("0x00000000000000000000000000000000000de910");
const ADMIN = getAddress("0x00000000000000000000000000000000000a11ce");
const AGENT = getAddress("0x000000000000000000000000000000000000a9e7");
const OTHER = getAddress("0x0000000000000000000000000000000000000bad");
const KEY = `0x${"ab".repeat(32)}` as Hex;
const TSLA = MAINNET_MARKETS.find((m) => m.symbol === "TSLA")!;
const NVDA = MAINNET_MARKETS.find((m) => m.symbol === "NVDA")!;

// ---- arguments and the deploy key ----

test("parseArgs reads the commands and flags", () => {
  const o = parseArgs(["deploy", "--admin", ADMIN, "--agent", AGENT, "--allow-mainnet", "--change-delay", "90000"]);
  assert.equal(o.command, "deploy");
  assert.equal(o.admin, ADMIN);
  assert.equal(o.agent, AGENT);
  assert.equal(o.allowMainnet, true);
  assert.equal(o.changeDelay, 90000n);
  assert.equal(o.resume, false);
  assert.equal(parseArgs(["check"]).changeDelay, BigInt(CHANGE_DELAY_SECONDS));
  assert.equal(parseArgs(["check"]).allowMainnet, false);
  assert.equal(parseArgs(["roles", "--write"]).write, true);
  assert.equal(parseArgs(["deploy", "--resume"]).resume, true);
});

test("parseArgs refuses a private key on the command line without echoing it", () => {
  for (const argv of [["deploy", KEY], ["deploy", "--admin", KEY], ["check", "ab".repeat(32)], ["deploy", `--key=${KEY}`]]) {
    assert.throws(
      () => parseArgs(argv),
      (e: Error) => /looks like a private key/.test(e.message) && !e.message.includes("abab"),
    );
  }
});

test("parseArgs refuses unknown commands, flags and bad values", () => {
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["broadcast"]), /usage/);
  assert.throws(() => parseArgs(["deploy", "--force"]), /unknown argument --force/);
  assert.throws(() => parseArgs(["deploy", "--write"]), /unknown argument --write/);
  assert.throws(() => parseArgs(["deploy", "--admin"]), /--admin needs a value/);
  assert.throws(() => parseArgs(["deploy", "--admin", "--agent", AGENT]), /--admin needs a value/);
  assert.throws(() => parseArgs(["deploy", "--admin", "0x1234"]), /not an address/);
  assert.throws(() => parseArgs(["deploy", "--change-delay", "2d"]), /whole seconds/);
});

test("loadDeployerKey reads the key from a file or the environment", () => {
  const files: Record<string, string> = { "k.txt": `${KEY}\n`, "bare.txt": "ab".repeat(32) };
  const read = (p: string) => {
    if (!(p in files)) throw new Error("ENOENT");
    return files[p];
  };
  assert.equal(loadDeployerKey({ MAINNET_DEPLOYER_KEY_FILE: "k.txt" }, read), KEY);
  assert.equal(loadDeployerKey({ MAINNET_DEPLOYER_KEY_FILE: "bare.txt" }, read), KEY);
  assert.equal(loadDeployerKey({ MAINNET_DEPLOYER_PRIVATE_KEY: KEY }, read), KEY);
  assert.equal(loadDeployerKey({}, read), undefined);
  assert.throws(() => loadDeployerKey({ MAINNET_DEPLOYER_KEY_FILE: "missing.txt" }, read), /cannot be read/);
});

test("loadDeployerKey refuses two sources, a malformed key and the testnet key, never echoing a key", () => {
  const read = () => KEY;
  const noKey = (e: Error) => !e.message.includes("abab") && !e.message.includes("cdcd");
  assert.throws(() => loadDeployerKey({ MAINNET_DEPLOYER_KEY_FILE: "k", MAINNET_DEPLOYER_PRIVATE_KEY: KEY }, read), (e: Error) => /not both/.test(e.message) && noKey(e));
  assert.throws(() => loadDeployerKey({ MAINNET_DEPLOYER_PRIVATE_KEY: `0x${"cd".repeat(31)}` }, read), (e: Error) => /one 32 byte hex private key/.test(e.message) && noKey(e));
  assert.throws(() => loadDeployerKey({ MAINNET_DEPLOYER_PRIVATE_KEY: KEY, DEPLOYER_PRIVATE_KEY: KEY.toUpperCase().replace("0X", "0x") }, read), (e: Error) => /testnet DEPLOYER_PRIVATE_KEY/.test(e.message) && noKey(e));
  assert.throws(() => loadDeployerKey({ MAINNET_DEPLOYER_PRIVATE_KEY: KEY, DEPLOYER_PRIVATE_KEY: "ab".repeat(32) }, read), /testnet DEPLOYER_PRIVATE_KEY/);
  assert.equal(loadDeployerKey({ MAINNET_DEPLOYER_PRIVATE_KEY: KEY, DEPLOYER_PRIVATE_KEY: `0x${"cd".repeat(32)}` }, read), KEY);
});

// ---- chain, delay and roles ----

test("assertChain refuses any chain but 4663 and a mainnet broadcast without the flag", () => {
  assert.throws(() => assertChain(46630, "check", false), /wrong chain: the RPC answers chain 46630/);
  assert.throws(() => assertChain(31337, "deploy", true), /wrong chain/);
  assert.throws(() => assertChain(46630, "roles", false), /wrong chain/);
  assert.throws(() => assertChain(4663, "deploy", false), /only with --allow-mainnet/);
  assert.doesNotThrow(() => assertChain(4663, "deploy", true));
  assert.doesNotThrow(() => assertChain(4663, "check", false));
  assert.doesNotThrow(() => assertChain(4663, "roles", false));
});

test("assertChangeDelay holds the 24 hour floor on mainnet and the escrow's maximum (V6-11)", () => {
  assert.throws(() => assertChangeDelay(4663, 0n), /below the mainnet floor/);
  assert.throws(() => assertChangeDelay(4663, 600n), /below the mainnet floor/);
  assert.throws(() => assertChangeDelay(4663, BigInt(MIN_CHANGE_DELAY_SECONDS) - 1n), /below the mainnet floor/);
  assert.doesNotThrow(() => assertChangeDelay(4663, BigInt(MIN_CHANGE_DELAY_SECONDS)));
  assert.doesNotThrow(() => assertChangeDelay(4663, BigInt(CHANGE_DELAY_SECONDS)));
  assert.throws(() => assertChangeDelay(4663, BigInt(MAX_CHANGE_DELAY_SECONDS) + 1n), /above the escrow's maximum/);
  assert.equal(MIN_CHANGE_DELAY_SECONDS, 86_400);
  assert.equal(CHANGE_DELAY_SECONDS, 172_800);
});

test("assertRoles refuses missing roles and any role on the deployer", () => {
  assert.doesNotThrow(() => assertRoles({ deployer: DEPLOYER, admin: ADMIN, agent: AGENT }));
  assert.throws(() => assertRoles({ deployer: DEPLOYER, agent: AGENT }), /--admin is required/);
  assert.throws(() => assertRoles({ deployer: DEPLOYER, admin: ADMIN }), /--agent is required/);
  assert.throws(() => assertRoles({ admin: ADMIN, agent: AGENT }), /no deployer/);
  assert.throws(() => assertRoles({ deployer: DEPLOYER, admin: zeroAddress, agent: AGENT }), /zero address/);
  assert.throws(() => assertRoles({ deployer: DEPLOYER, admin: DEPLOYER.toLowerCase() as Address, agent: AGENT }), /the admin is the deployer/);
  assert.throws(() => assertRoles({ deployer: DEPLOYER, admin: ADMIN, agent: DEPLOYER }), /the agent is the deployer/);
  assert.throws(() => assertRoles({ deployer: DEPLOYER, admin: ADMIN, agent: ADMIN }), /the admin and the agent are the same/);
});

// ---- the market config ----

test("the launch set is TSLA, NVDA, AMZN, AMD and PLTR with distinct checksummed addresses", () => {
  assert.deepEqual(MAINNET_MARKETS.map((m) => m.symbol), ["TSLA", "NVDA", "AMZN", "AMD", "PLTR"]);
  const addresses = MAINNET_MARKETS.flatMap((m) => [m.token, m.feed, m.pool]);
  for (const a of addresses) assert.equal(a, getAddress(a));
  assert.equal(new Set(addresses.map((a) => a.toLowerCase())).size, addresses.length);
});

test("TSLA carries the decided caps and every other market's caps are marked as proposals", () => {
  assert.equal(TSLA.capsStatus, "decided");
  const caps = capsUnits(TSLA);
  assert.deepEqual(caps.sell, { maxOrder: parseUnits("2", 18), maxOpen: parseUnits("25", 18), minOrder: parseUnits("0.01", 18) });
  assert.deepEqual(caps.buy, { maxOrder: 1_000_000_000n, maxOpen: 10_000_000_000n, minOrder: 5_000_000n });
  for (const m of MAINNET_MARKETS.filter((m) => m.symbol !== "TSLA")) {
    assert.equal(m.capsStatus, "proposal", m.symbol);
    assert.deepEqual(m.buy, TSLA.buy, `${m.symbol} buy caps equal TSLA's`);
  }
});

test("proposed sell caps are within 5 percent of TSLA's dollar value at the sizing price", () => {
  const usd = (m: MainnetMarketSpec, amount: string) => Number(amount) * m.sizedAtPrice;
  for (const m of MAINNET_MARKETS) {
    for (const key of ["maxOrder", "maxOpen"] as const) {
      const ratio = usd(m, m.sell[key]) / usd(TSLA, TSLA.sell[key]);
      assert.ok(ratio > 0.95 && ratio < 1.05, `${m.symbol} sell ${key} is ${ratio.toFixed(3)} of TSLA's`);
    }
    const min = usd(m, m.sell.minOrder);
    assert.ok(min >= 3 && min <= 6, `${m.symbol} sell minimum is ${min.toFixed(2)} USD`);
  }
});

test("every market's caps pass the escrow's setCaps rule and maxStaleness sits between 1 and 24 hours", () => {
  for (const m of MAINNET_MARKETS) {
    for (const side of Object.values(capsUnits(m))) {
      assert.ok(side.maxOrder <= side.maxOpen && side.minOrder <= side.maxOrder && side.minOrder > 0n, m.symbol);
    }
    assert.ok(m.maxStaleness >= 3600 && m.maxStaleness < 24 * 3600, `${m.symbol} maxStaleness ${m.maxStaleness}`);
    assert.ok(m.stalenessWhy.length > 20, `${m.symbol} explains its maxStaleness`);
    const input = marketInput(m);
    assert.equal(input.checkOraclePaused, true);
    assert.ok(input.maxDeviationBps > 0 && input.maxDeviationBps < 10_000);
    assert.ok(input.maxSlippageBps > 0 && input.maxSlippageBps < 10_000);
  }
});

// ---- on-chain market checks ----

function goodReads(spec: MainnetMarketSpec): MarketReads {
  return {
    tokenHasCode: true,
    tokenSymbol: spec.symbol,
    tokenDecimals: 18,
    oraclePaused: false,
    feedHasCode: true,
    feedDescription: spec.feedDescription,
    feedDecimals: 8,
    feedAnswer: 42_000_000_000n,
    feedUpdatedAt: 1n,
    poolHasCode: true,
    poolToken0: spec.stockIsToken0 ? spec.token : USDG,
    poolToken1: spec.stockIsToken0 ? USDG : spec.token,
    poolFee: spec.fee,
    factoryPool: spec.pool,
    usdgDecimals: 6,
  };
}

test("marketProblems passes a market that matches the chain, in both token orders", () => {
  assert.deepEqual(marketProblems(TSLA, goodReads(TSLA)), []);
  assert.deepEqual(marketProblems(NVDA, goodReads(NVDA)), []);
});

test("marketProblems refuses a feed description, decimals or answer mismatch", () => {
  assert.match(marketProblems(TSLA, { ...goodReads(TSLA), feedDescription: "RHNVDA / USD" }).join(), /feed description is "RHNVDA \/ USD", expected "RHTSLA \/ USD"/);
  assert.match(marketProblems(TSLA, { ...goodReads(TSLA), feedDecimals: 18 }).join(), /feed has 18 decimals/);
  assert.match(marketProblems(TSLA, { ...goodReads(TSLA), feedAnswer: 0n }).join(), /not positive/);
  assert.match(marketProblems(TSLA, { ...goodReads(TSLA), feedHasCode: false }).join(), /no contract at feed/);
});

test("marketProblems refuses a pool without the token, a flipped order, another fee and a pool the factory does not return", () => {
  const r = goodReads(TSLA);
  assert.match(marketProblems(TSLA, { ...r, poolToken0: USDG, poolToken1: NVDA.token }).join(), /pairs .* not TSLA and USDG/);
  assert.match(marketProblems(TSLA, { ...r, poolToken0: TSLA.token, poolToken1: NVDA.token }).join(), /not TSLA and USDG/);
  assert.match(marketProblems(TSLA, { ...r, poolToken0: USDG, poolToken1: TSLA.token }).join(), /token order .* expected TSLA as token0/);
  assert.match(marketProblems(TSLA, { ...r, poolFee: 500 }).join(), /pool fee is 500, expected 3000/);
  assert.match(marketProblems(TSLA, { ...r, factoryPool: OTHER }).join(), /factory returns pool/);
  assert.match(marketProblems(TSLA, { ...r, poolHasCode: false }).join(), /no contract at pool/);
});

test("marketProblems refuses a wrong token, wrong decimals and a paused oracle", () => {
  const r = goodReads(TSLA);
  assert.match(marketProblems(TSLA, { ...r, tokenSymbol: "NVDA" }).join(), /token symbol is "NVDA"/);
  assert.match(marketProblems(TSLA, { ...r, tokenDecimals: 6 }).join(), /token has 6 decimals/);
  assert.match(marketProblems(TSLA, { ...r, oraclePaused: true }).join(), /oraclePaused\(\) is true/);
  assert.match(marketProblems(TSLA, { ...r, usdgDecimals: 18 }).join(), /USDG has 18 decimals/);
  assert.match(marketProblems(TSLA, { ...r, tokenHasCode: false }).join(), /no contract at token/);
});

// ---- runtime code ----

test("codeMatches masks the immutables and nothing else", () => {
  const built = "0x6000aaaa6001bbbb6002" as Hex;
  const refs = { "1": [{ start: 2, length: 2 }], "2": [{ start: 6, length: 2 }] };
  assert.equal(codeMatches(built, refs, "0x60001234600156786002"), true);
  assert.equal(codeMatches(built, refs, "0x6000123460015678600f"), false);
  assert.equal(codeMatches(built, refs, "0x600012346001567860"), false);
  assert.equal(codeMatches(built, {}, "0x60001234600156786002"), false);
  assert.equal(codeMatches(built, refs, "0x"), false);
});

// ---- read-back ----

function chainMarket(spec: MainnetMarketSpec): ChainMarket {
  const input = marketInput(spec);
  return { enabled: true, ...input, tokenIsToken0: spec.stockIsToken0, feedDecimals: 8, priceScale: 10n ** 20n };
}

function goodEscrow(owner: Address = DEPLOYER, pendingOwner: Address = ADMIN): EscrowReads {
  const markets: EscrowReads["markets"] = {};
  for (const m of MAINNET_MARKETS) markets[m.symbol] = { config: chainMarket(m), caps: capsUnits(m), pendingReadyAt: 0n, status: { feedOk: true } };
  return {
    codeMatchesBuild: true,
    owner,
    pendingOwner,
    agent: AGENT,
    pendingAgent: { agent: zeroAddress, readyAt: 0n },
    changeDelay: BigInt(CHANGE_DELAY_SECONDS),
    usdg: USDG,
    paused: false,
    marketTokens: MAINNET_MARKETS.map((m) => m.token),
    markets,
  };
}

const expected: Expected = { deployer: DEPLOYER, admin: ADMIN, agent: AGENT, changeDelay: BigInt(CHANGE_DELAY_SECONDS), markets: MAINNET_MARKETS };

test("readbackProblems reports a pending handover right after deploy and an accepted one later", () => {
  assert.deepEqual(readbackProblems(expected, goodEscrow()), { problems: [], handover: "pending" });
  assert.deepEqual(readbackProblems(expected, goodEscrow(ADMIN, zeroAddress)), { problems: [], handover: "accepted" });
});

test("readbackProblems refuses ownership left on the deployer or sent elsewhere", () => {
  const notStarted = readbackProblems(expected, goodEscrow(DEPLOYER, zeroAddress));
  assert.equal(notStarted.handover, "none");
  assert.match(notStarted.problems.join(), /ownership not handed over/);
  assert.match(readbackProblems(expected, goodEscrow(DEPLOYER, OTHER)).problems.join(), /pending owner is 0x0000000000000000000000000000000000000bad, not the admin/i);
  assert.match(readbackProblems(expected, goodEscrow(DEPLOYER, DEPLOYER)).problems.join(), /the deployer is the pending owner/);
  assert.match(readbackProblems(expected, goodEscrow(OTHER, zeroAddress)).problems.join(), /owner is 0x0000000000000000000000000000000000000bad/i);
  assert.match(readbackProblems(expected, goodEscrow(ADMIN, OTHER)).problems.join(), /owner is .* with pending owner/);
});

test("readbackProblems refuses a wrong or queued agent, a deployer agent, the delay, the code and a pause", () => {
  const with_ = (patch: Partial<EscrowReads>) => readbackProblems(expected, { ...goodEscrow(), ...patch }).problems.join();
  assert.match(with_({ agent: OTHER }), /agent is 0x0000000000000000000000000000000000000bad/i);
  assert.match(with_({ agent: DEPLOYER }), /the deployer is the agent/);
  assert.match(with_({ pendingAgent: { agent: OTHER, readyAt: 5n } }), /agent change .* is queued/);
  assert.match(with_({ changeDelay: 600n }), /change delay is 600 s, expected 172800 s/);
  assert.match(with_({ changeDelay: 600n }), /below the mainnet floor/);
  assert.match(with_({ codeMatchesBuild: false }), /runtime code does not match/);
  assert.match(with_({ paused: true }), /paused/);
  assert.match(with_({ usdg: OTHER }), /escrow USDG is/);
});

test("readbackProblems refuses a market outside the launch set, wrong caps, a queued change and a config drift", () => {
  const r = goodEscrow();
  assert.match(readbackProblems(expected, { ...r, marketTokens: [...r.marketTokens, OTHER] }).problems.join(), /outside the launch set/);
  const caps = structuredClone(r);
  caps.markets.AMD.caps.sell.maxOpen += 1n;
  assert.match(readbackProblems(expected, caps).problems.join(), /AMD: caps on chain differ/);
  const queued = structuredClone(r);
  queued.markets.PLTR.pendingReadyAt = 1n;
  assert.match(readbackProblems(expected, queued).problems.join(), /PLTR: a market change is queued/);
  const drift = structuredClone(r);
  drift.markets.NVDA.config.maxStaleness = 6 * 3600;
  drift.markets.NVDA.config.tokenIsToken0 = true;
  drift.markets.NVDA.config.enabled = false;
  const text = readbackProblems(expected, drift).problems.join();
  assert.match(text, /NVDA: maxStaleness 21600, expected 28800/);
  assert.match(text, /NVDA: token order/);
  assert.match(text, /NVDA: market disabled/);
  const stale = structuredClone(r);
  stale.markets.TSLA.status.feedOk = false;
  assert.match(readbackProblems(expected, stale).problems.join(), /TSLA: the feed does not give a usable answer/);
  const missing = structuredClone(r);
  missing.markets.AMZN.config = { ...missing.markets.AMZN.config, feed: zeroAddress };
  assert.match(readbackProblems(expected, missing).problems.join(), /AMZN: no market on the escrow/);
});

// ---- plan and reruns ----

test("plan deploys, configures every market and hands ownership over last", () => {
  const actions = plan(expected, {});
  assert.deepEqual(actions[0], { kind: "deploy" });
  assert.deepEqual(actions.at(-1), { kind: "transferOwnership" });
  assert.equal(actions.length, 2 + 2 * MAINNET_MARKETS.length);
  for (const m of MAINNET_MARKETS) {
    const set = actions.findIndex((a) => a.kind === "setMarket" && a.symbol === m.symbol);
    const caps = actions.findIndex((a) => a.kind === "setCaps" && a.symbol === m.symbol);
    assert.ok(set > 0 && caps === set + 1, m.symbol);
  }
});

test("plan resumes only what is missing and refuses a drifted market or a deployer that lost ownership", () => {
  const r = goodEscrow(DEPLOYER, zeroAddress);
  const partial = structuredClone(r.markets);
  partial.PLTR.config = { ...partial.PLTR.config, feed: zeroAddress };
  partial.AMD.caps.buy.maxOrder = 0n;
  assert.deepEqual(plan(expected, { escrow: { owner: DEPLOYER, pendingOwner: zeroAddress, markets: partial } }), [
    { kind: "setCaps", symbol: "AMD" },
    { kind: "setMarket", symbol: "PLTR" },
    { kind: "transferOwnership" },
  ]);
  assert.deepEqual(plan(expected, { escrow: { owner: DEPLOYER, pendingOwner: ADMIN, markets: r.markets } }), []);
  const drift = structuredClone(r.markets);
  drift.TSLA.config.pool = OTHER;
  assert.throws(() => plan(expected, { escrow: { owner: DEPLOYER, pendingOwner: zeroAddress, markets: drift } }), /TSLA exists on the escrow with another configuration/);
  assert.throws(() => plan(expected, { escrow: { owner: ADMIN, pendingOwner: zeroAddress, markets: r.markets } }), /no longer owns the escrow/);
});

test("assertDeployAllowed refuses a rerun on an existing deployment and a used deploy key", () => {
  const escrow = OTHER;
  assert.throws(() => assertDeployAllowed({ fileEscrow: escrow, escrowHasCode: true, handover: "pending", resume: false, deployerNonce: 12 }), /existing deployment: .* handed over \(pending\)/);
  assert.throws(() => assertDeployAllowed({ fileEscrow: escrow, escrowHasCode: true, handover: "accepted", resume: true, deployerNonce: 12 }), /existing deployment: .* handed over \(accepted\)/);
  assert.throws(() => assertDeployAllowed({ fileEscrow: escrow, escrowHasCode: true, handover: "none", resume: false, deployerNonce: 3 }), /pass --resume/);
  assert.equal(assertDeployAllowed({ fileEscrow: escrow, escrowHasCode: true, handover: "none", resume: true, deployerNonce: 3 }), "resume");
  assert.throws(() => assertDeployAllowed({ fileEscrow: escrow, escrowHasCode: false, handover: "unknown", resume: true, deployerNonce: 0 }), /has no code on this chain/);
  assert.throws(() => assertDeployAllowed({ escrowHasCode: false, handover: "unknown", resume: true, deployerNonce: 0 }), /--resume needs a deployment file/);
  assert.throws(() => assertDeployAllowed({ escrowHasCode: false, handover: "unknown", resume: false, deployerNonce: 1 }), /already sent 1 transaction/);
  assert.equal(assertDeployAllowed({ escrowHasCode: false, handover: "unknown", resume: false, deployerNonce: 0 }), "fresh");
});

// ---- the deployment file ----

test("the deployment file is built from the read-back and parses as a shared Deployment", () => {
  const escrow = getAddress("0x00000000000000000000000000000000000e5c00");
  const facts = Object.fromEntries(MAINNET_MARKETS.map((m) => [m.symbol, { fee: m.fee, feedDescription: m.feedDescription }]));
  const pending = deploymentRecord({
    chainId: 4663,
    escrow,
    escrowBlock: 128_000_000n,
    deployer: DEPLOYER,
    reads: goodEscrow(),
    markets: MAINNET_MARKETS,
    marketFacts: facts,
    transactions: [{ label: "deploy VeilstopEscrow", hash: `0x${"11".repeat(32)}`, block: "128000000", gasUsed: "4811341" }],
    readAt: { block: 128_000_001n, timestamp: 1n },
    handover: "pending",
    admin: ADMIN,
    status: "complete",
  });
  assert.equal(pending.admin, ADMIN);
  assert.equal(pending.owner, DEPLOYER);
  assert.equal(pending.ownershipHandover, "pending");
  assert.equal(pending.changeDelay, "172800");
  const parsed = parseDeployment(JSON.parse(JSON.stringify(pending, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
  assert.equal(parsed.escrow, escrow);
  assert.equal(parsed.agent, AGENT);
  assert.equal(parsed.chainId, 4663);
  assert.deepEqual(Object.keys(parsed.markets), ["TSLA", "NVDA", "AMZN", "AMD", "PLTR"]);
  assert.equal(parsed.markets.NVDA.stockIsToken0, false);
  assert.equal(parsed.markets.NVDA.fee, 500);
  assert.equal(parsed.markets.TSLA.pool, TSLA.pool);
  const accepted = deploymentRecord({ ...{ chainId: 4663, escrow, escrowBlock: 1n, deployer: DEPLOYER, markets: MAINNET_MARKETS, marketFacts: facts, transactions: [], readAt: { block: 2n, timestamp: 1n } }, reads: goodEscrow(ADMIN, zeroAddress), handover: "accepted", admin: ADMIN, status: "complete" });
  assert.equal(accepted.admin, ADMIN);
  assert.equal(accepted.pendingOwner, zeroAddress);
});

// ---- rehearsal overrides and formatting ----

test("rehearsal overrides apply on anvil only", () => {
  assert.equal(applyRehearsalOverrides(MAINNET_MARKETS, undefined, "Nitro/v3"), MAINNET_MARKETS);
  const json = JSON.stringify({ TSLA: { feedDescription: "RHTSLA / EUR" } });
  assert.throws(() => applyRehearsalOverrides(MAINNET_MARKETS, json, "Nitro/v3.6.0"), /fork rehearsals only/);
  assert.throws(() => applyRehearsalOverrides(MAINNET_MARKETS, JSON.stringify({ NFLX: {} }), "anvil/v1.5.1"), /unknown market NFLX/);
  const out = applyRehearsalOverrides(MAINNET_MARKETS, json, "anvil/v1.5.1");
  assert.equal(out.find((m) => m.symbol === "TSLA")?.feedDescription, "RHTSLA / EUR");
  assert.equal(out.find((m) => m.symbol === "NVDA")?.feedDescription, NVDA.feedDescription);
  assert.equal(MAINNET_MARKETS[0].feedDescription, "RHTSLA / USD");
});

test("ethText rounds up to the shown digits", () => {
  assert.equal(ethText(0n), "0.000000");
  assert.equal(ethText(1n), "0.000001");
  assert.equal(ethText(1_000_000_000_000_000_000n), "1.000000");
  assert.equal(ethText(123_456_789_000_000n, 6), "0.000124");
  assert.equal(ethText(123_456_789_000_000n, 9), "0.000123457");
});

// ---- review fixes: nonces, intent, caps, build, pools, URLs, calldata ----

test("assertNoTxInFlight refuses when the pending nonce is ahead of the latest one", () => {
  assert.equal(assertNoTxInFlight(0, 0), 0);
  assert.equal(assertNoTxInFlight(7, 7), 7);
  assert.throws(() => assertNoTxInFlight(0, 1), /1 transaction\(s\) in flight \(nonce 0 confirmed, 1 pending\)/);
  assert.throws(() => assertNoTxInFlight(3, 5), /2 transaction\(s\) in flight/);
});

test("assertDeployAllowed handles a file written before the deploy receipt", () => {
  const escrow = getContractAddress({ from: DEPLOYER, nonce: 0n });
  const hash = `0x${"22".repeat(32)}` as Hex;
  const base = { fileEscrow: escrow, escrowHasCode: false, handover: "unknown" as const, resume: false };
  // The deploy never landed and nonce 0 is still free: send it again at the same nonce and address.
  assert.equal(assertDeployAllowed({ ...base, deployerNonce: 0, recordedDeploy: { hash, nonce: 0, receipt: "missing" } }), "fresh");
  assert.throws(() => assertDeployAllowed({ ...base, deployerNonce: 0, recordedDeploy: { hash, nonce: 0, receipt: "reverted" } }), /reverted .* use a fresh deploy key/);
  assert.throws(() => assertDeployAllowed({ ...base, deployerNonce: 1, recordedDeploy: { hash, nonce: 0, receipt: "missing" } }), /run recover <address>/);
  assert.throws(() => assertDeployAllowed({ ...base, deployerNonce: 0 }), /has no code on this chain/);
  // The deploy landed after the run stopped: the escrow has code and the setup resumes.
  assert.equal(assertDeployAllowed({ ...base, escrowHasCode: true, handover: "none", resume: true, deployerNonce: 1, recordedDeploy: { hash, nonce: 0, receipt: "success" } }), "resume");
});

test("deployingRecord keeps the predicted escrow and the hash, and parses as no finished deployment", () => {
  const escrow = getContractAddress({ from: DEPLOYER, nonce: 0n });
  const hash = `0x${"33".repeat(32)}` as Hex;
  const r = deployingRecord({ chainId: 4663, escrow, deployer: DEPLOYER, admin: ADMIN, agent: AGENT, changeDelay: 172_800n, inFlight: { label: "deploy VeilstopEscrow", hash, nonce: 0 } });
  assert.equal(r.status, "deploying");
  assert.equal(r.escrow, escrow);
  assert.equal(r.inFlight.hash, hash);
  assert.equal(r.admin, ADMIN);
  assert.throws(() => parseDeployment(JSON.parse(JSON.stringify(r))), /escrowBlock missing/);
});

test("the deployment file records the intended admin, never the deploy key that still owns the escrow", () => {
  const facts = Object.fromEntries(MAINNET_MARKETS.map((m) => [m.symbol, { fee: m.fee, feedDescription: m.feedDescription }]));
  const build = buildFacts("abc123", "0x6000", "0x6001");
  const r = deploymentRecord({ chainId: 4663, escrow: OTHER, escrowBlock: 1n, deployer: DEPLOYER, admin: ADMIN, status: "unfinished", build, reads: goodEscrow(DEPLOYER, zeroAddress), markets: MAINNET_MARKETS, marketFacts: facts, transactions: [], readAt: { block: 2n, timestamp: 1n }, handover: "none" });
  assert.equal(r.admin, ADMIN);
  assert.equal(r.owner, DEPLOYER);
  assert.equal(r.status, "unfinished");
  assert.deepEqual(r.build, { commit: "abc123", bytecodeKeccak: keccak256("0x6000"), deployedBytecodeKeccak: keccak256("0x6001") });
});

test("readbackProblems never calls a deployer owned escrow handed over, even when the admin given is the deployer", () => {
  // What roles did before: the admin read from an intermediate file was the deployer.
  const asDeployer = { ...expected, admin: DEPLOYER };
  const res = readbackProblems(asDeployer, goodEscrow(DEPLOYER, zeroAddress));
  assert.equal(res.handover, "none");
  assert.match(res.problems.join(), /the expected admin is the deployer/);
  assert.match(res.problems.join(), /ownership not handed over/);
  const pendingToSelf = readbackProblems(asDeployer, goodEscrow(DEPLOYER, DEPLOYER));
  assert.equal(pendingToSelf.handover, "none");
  assert.ok(pendingToSelf.problems.length > 0);
});

test("assertSameIntent refuses to resume a file started for other roles", () => {
  const roles = { deployer: DEPLOYER, admin: ADMIN, agent: AGENT };
  assert.doesNotThrow(() => assertSameIntent({}, roles));
  assert.doesNotThrow(() => assertSameIntent({ deployer: DEPLOYER.toLowerCase(), admin: ADMIN, agent: AGENT }, roles));
  assert.throws(() => assertSameIntent({ admin: OTHER }, roles), /started with admin 0x0000000000000000000000000000000000000bad/i);
  assert.throws(() => assertSameIntent({ agent: OTHER }, roles), /started with agent/);
});

test("creationNonce finds the nonce that created an escrow and nothing else", () => {
  const at3 = getContractAddress({ from: DEPLOYER, nonce: 3n });
  assert.equal(creationNonce(DEPLOYER, at3, 12), 3);
  assert.equal(creationNonce(DEPLOYER, at3, 3), undefined);
  assert.equal(creationNonce(ADMIN, at3, 12), undefined);
});

test("assertCapsDecided refuses proposed caps without --accept-proposed-caps", () => {
  assert.throws(() => assertCapsDecided(MAINNET_MARKETS, false), /caps of NVDA, AMZN, AMD, PLTR are still a proposal/);
  assert.deepEqual(assertCapsDecided(MAINNET_MARKETS, true), ["NVDA", "AMZN", "AMD", "PLTR"]);
  assert.deepEqual(assertCapsDecided([TSLA], false), []);
  assert.equal(parseArgs(["deploy", "--accept-proposed-caps"]).acceptProposedCaps, true);
  assert.throws(() => parseArgs(["roles", "--accept-proposed-caps"]), /unknown argument/);
});

test("parseArgs reads recover with its escrow address", () => {
  const o = parseArgs(["recover", OTHER, "--admin", ADMIN, "--agent", AGENT]);
  assert.equal(o.command, "recover");
  assert.equal(o.recover, OTHER);
  assert.throws(() => parseArgs(["recover", "--admin", ADMIN]), /recover needs the escrow address/);
  assert.throws(() => parseArgs(["recover", "0x12"]), /not an address/);
});

test("assertBuildTraceable refuses a dirty contracts tree and a stale artifact", () => {
  assert.doesNotThrow(() => assertBuildTraceable({ porcelain: "", artifactMtimeMs: 2, newestSourceMtimeMs: 1 }));
  assert.doesNotThrow(() => assertBuildTraceable({ porcelain: "\n", artifactMtimeMs: 2, newestSourceMtimeMs: 2 }));
  assert.throws(() => assertBuildTraceable({ porcelain: " M contracts/src/VeilstopEscrow.sol\n", artifactMtimeMs: 2, newestSourceMtimeMs: 1 }), /uncommitted changes \(1 path/);
  assert.throws(() => assertBuildTraceable({ porcelain: "?? contracts/src/New.sol\r\n M contracts/foundry.toml\r\n", artifactMtimeMs: 2, newestSourceMtimeMs: 1 }), /2 path/);
  assert.throws(() => assertBuildTraceable({ porcelain: "", artifactMtimeMs: 1, newestSourceMtimeMs: 2 }), /run forge build/);
});

test("poolPriceUsd reads slot0 in both token orders and poolProblems refuses no liquidity or a price off the band", () => {
  const Q96 = 1n << 96n;
  // 400 USD per stock with the stock as token0: raw price 400e6 / 1e18 = 4e-10 per base unit.
  const sqrt0 = BigInt(Math.round(Math.sqrt(4e-10) * 2 ** 48)) * (Q96 >> 48n);
  const p0 = poolPriceUsd(sqrt0, true);
  assert.ok(p0 > 399n * 10n ** 8n && p0 < 401n * 10n ** 8n, `token0 price ${p0}`);
  const sqrt1 = BigInt(Math.round(Math.sqrt(1 / 4e-10) * 2 ** 32)) * (Q96 >> 32n);
  const p1 = poolPriceUsd(sqrt1, false);
  assert.ok(p1 > 399n * 10n ** 8n && p1 < 401n * 10n ** 8n, `token1 price ${p1}`);
  assert.equal(poolPriceUsd(0n, true), 0n);
  const feed = 400n * 10n ** 8n;
  const ok = poolProblems(TSLA, { liquidity: 10n ** 18n, sqrtPriceX96: sqrt0, feedAnswer: feed, feedAgeSeconds: 60 });
  assert.deepEqual(ok, { problems: [], warnings: [] });
  assert.match(poolProblems(TSLA, { liquidity: 0n, sqrtPriceX96: sqrt0, feedAnswer: feed, feedAgeSeconds: 60 }).problems.join(), /no in-range liquidity/);
  assert.match(poolProblems(TSLA, { liquidity: 1n, sqrtPriceX96: sqrt0, feedAnswer: 300n * 10n ** 8n, feedAgeSeconds: 60 }).problems.join(), /bps from the feed .* above the 300 bps band/);
  assert.match(poolProblems(TSLA, { liquidity: 1n, sqrtPriceX96: sqrt0, feedAnswer: feed, feedAgeSeconds: TSLA.maxStaleness + 1 }).warnings.join(), /above maxStaleness/);
});

test("redactUrls removes keys from paths, hosts, user info and query strings in any case", () => {
  const out = redactUrls("POST HTTPS://user:pw@node.example.io/v2/k3y?apikey=s3cret failed, retry wss://abc123.rpc.example.com and http://key.alchemy.example");
  for (const secret of ["user", "pw@", "k3y", "s3cret", "abc123", "key.alchemy"]) assert.ok(!out.includes(secret), `${secret} in ${out}`);
  assert.match(out, /HTTPS:\/\/<redacted> failed/);
  assert.equal(redactUrls("see https://robinhoodchain.blockscout.com"), "see https://robinhoodchain.blockscout.com");
  assert.equal(redactUrls("rpc https://rpc.mainnet.chain.robinhood.com/x?y=1"), "rpc https://rpc.mainnet.chain.robinhood.com/<redacted>");
  assert.equal(redactUrls("anvil http://127.0.0.1:8547 down"), "anvil http://127.0.0.1:8547 down");
  assert.match(redactUrls("https://user@rpc.mainnet.chain.robinhood.com/"), /^https:\/\/<redacted>$/);
});

test("redactUrls removes configured RPC values verbatim and percent encoded, inside viem-like nested errors", () => {
  const rpc = "https://robinhood-mainnet.g.provider.example/v2/AbCdEf0123456789";
  const viem = [
    "HTTP request failed.",
    "",
    "Status: 429",
    `URL: ${rpc}`,
    'Request body: {"method":"eth_chainId","params":[]}',
    "",
    `Details: The request took too long to respond. URL: ${rpc.toUpperCase().replace("HTTPS", "https")}`,
    `Cause: TimeoutError: fetch to ${encodeURIComponent(rpc)} timed out (key AbCdEf0123456789, host robinhood-mainnet.g.provider.example)`,
    "Version: viem@2.58.0",
  ].join("\n");
  const out = redactUrls(viem, [rpc, undefined]);
  assert.ok(!out.includes("AbCdEf0123456789"), out);
  assert.ok(!out.toLowerCase().includes("abcdef0123456789"), out);
  assert.ok(!out.includes("robinhood-mainnet.g.provider.example"), out);
  assert.ok(!out.includes(encodeURIComponent(rpc)), out);
  assert.match(out, /URL: <redacted>/);
  assert.match(out, /Status: 429/);
  assert.match(out, /Version: viem@2.58.0/);
});

test("redactedHost keeps public hosts and hides provider subdomains", () => {
  assert.equal(redactedHost("https://rpc.mainnet.chain.robinhood.com"), "rpc.mainnet.chain.robinhood.com");
  assert.equal(redactedHost("http://127.0.0.1:8547"), "127.0.0.1");
  assert.equal(redactedHost("https://k3y123.rpc.provider.example/v2/x"), "<redacted>.provider.example");
  assert.equal(redactedHost("https://provider.example/k3y"), "<redacted>");
  assert.equal(redactedHost("http://10.0.0.5:8545"), "<redacted>");
  assert.equal(redactedHost("not a url"), "<redacted>");
});

test("actionData encodes the constructor and every call as the escrow ABI expects", () => {
  const build: EscrowBuild = { abi: veilstopEscrowAbi as Abi, bytecode: "0x6080", deployedBytecode: "0x", immutables: {} };
  const ctx = { build, deployer: DEPLOYER, agent: AGENT, admin: ADMIN, changeDelay: 172_800n, markets: MAINNET_MARKETS };
  const deploy = actionData({ kind: "deploy" }, ctx);
  assert.equal(deploy.create, true);
  const ctor = decodeDeployData({ abi: veilstopEscrowAbi as Abi, bytecode: "0x6080", data: deploy.data });
  // initialOwner is the deployer until the handover, then usdg, agent and changeDelay.
  assert.deepEqual(ctor.args, [DEPLOYER, USDG, AGENT, 172_800n]);
  const transfer = decodeFunctionData({ abi: veilstopEscrowAbi, data: actionData({ kind: "transferOwnership" }, ctx).data });
  assert.equal(transfer.functionName, "transferOwnership");
  assert.deepEqual(transfer.args, [ADMIN]);
  const market = decodeFunctionData({ abi: veilstopEscrowAbi, data: actionData({ kind: "setMarket", symbol: "NVDA" }, ctx).data });
  assert.equal(market.functionName, "setMarket");
  assert.equal(market.args?.[0], NVDA.token);
  assert.deepEqual(market.args?.[1], marketInput(NVDA));
  const caps = decodeFunctionData({ abi: veilstopEscrowAbi, data: actionData({ kind: "setCaps", symbol: "AMD" }, ctx).data });
  const amd = MAINNET_MARKETS.find((m) => m.symbol === "AMD")!;
  assert.equal(caps.functionName, "setCaps");
  assert.deepEqual(caps.args, [amd.token, capsUnits(amd).sell, capsUnits(amd).buy]);
  assert.throws(() => actionData({ kind: "setCaps", symbol: "NFLX" }, ctx), /no NFLX in the config/);
});

test("plan sends setMarket but not setCaps when the caps landed and setMarket did not", () => {
  const r = goodEscrow(DEPLOYER, zeroAddress);
  const markets = structuredClone(r.markets);
  markets.AMZN.config = { ...markets.AMZN.config, feed: zeroAddress };
  assert.deepEqual(plan(expected, { escrow: { owner: DEPLOYER, pendingOwner: zeroAddress, markets } }), [{ kind: "setMarket", symbol: "AMZN" }, { kind: "transferOwnership" }]);
});

test("readbackProblems: a log scan that misses a market the escrow holds is incomplete (F11-04)", () => {
  const partial = { ...goodEscrow(ADMIN, zeroAddress), marketTokens: MAINNET_MARKETS.filter((m) => m.symbol !== "NVDA").map((m) => m.token) };
  assert.match(readbackProblems(expected, partial).problems.join(), /NVDA: set on the escrow but missing from the MarketUpdated logs/);
  const empty = { ...goodEscrow(ADMIN, zeroAddress), marketTokens: [] };
  assert.equal(readbackProblems(expected, empty).problems.filter((p) => /missing from the MarketUpdated logs/.test(p)).length, MAINNET_MARKETS.length);
});
