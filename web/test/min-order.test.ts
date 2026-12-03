import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  createPublicClient,
  custom,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
} from "viem";
import { STOCK_PRICE_SCALE, veilstopEscrowAbi } from "@veilstop/shared";

import { isMissingFunction, isShortCapsResult, legacyCapsAbi, preflightProblem, type PreflightState } from "../src/lib/preflight.ts";
import { checkTicket, type MarketFacts, type TicketInput } from "../src/lib/ticket.ts";

// The testnet caps from ops/scripts/deploy-testnet.ts: sell 0.01 to 5 TSLA, buy 5 to 2,000 USDG.
const caps = {
  sell: { maxOrder: 5n * 10n ** 18n, maxOpen: 50n * 10n ** 18n, minOrder: 10n ** 16n },
  buy: { maxOrder: 2_000n * 10n ** 6n, maxOpen: 20_000n * 10n ** 6n, minOrder: 5n * 10n ** 6n },
  openSell: 0n,
  openBuy: 0n,
};
const ok: PreflightState = { paused: false, enabled: true, caps };

test("preflight refuses an amount below the escrow's minimum and passes the minimum itself", () => {
  assert.equal(preflightProblem(ok, false, 10n ** 16n - 1n), "The amount is below the escrow's per-order minimum for this market.");
  assert.equal(preflightProblem(ok, false, 10n ** 16n), null);
  assert.equal(preflightProblem(ok, true, 5n * 10n ** 6n - 1n), "The amount is below the escrow's per-order minimum for this market.");
  assert.equal(preflightProblem(ok, true, 5n * 10n ** 6n), null);
  // Each side has its own minimum in its own unit: 5 USDG in base units is dust as TSLA.
  assert.match(preflightProblem(ok, false, 5n * 10n ** 6n)!, /minimum/);
});

test("preflight keeps the escrow's order of checks: zero, closed side and the maximum come before the minimum", () => {
  assert.match(preflightProblem(ok, false, 0n)!, /more than zero/);
  const closed = { ...caps, sell: { maxOrder: 0n, maxOpen: 0n, minOrder: 10n ** 16n } };
  assert.match(preflightProblem({ ...ok, caps: closed }, false, 1n)!, /no sell orders/);
  assert.match(preflightProblem(ok, false, 5n * 10n ** 18n + 1n)!, /per-order limit/);
  const noMin = { ...caps, sell: { ...caps.sell, minOrder: 0n } };
  assert.equal(preflightProblem({ ...ok, caps: noMin }, false, 1n), null, "a minimum of zero allows any amount above zero");
});

const market: MarketFacts = {
  feedPrice: 38_800_000_000n,
  maxSlippageBps: 500,
  priceScale: STOCK_PRICE_SCALE,
  tokenDecimals: 18,
  usdgDecimals: 6,
  balance: 10n * 10n ** 18n,
  usdgBalance: 10_000n * 10n ** 6n,
  caps,
};
const sell = (amount: string): TicketInput => ({ kind: "stop", amount, stop: "380", takeProfit: "", trail: "", entry: "", slippageBps: 100 });
const dip = (amount: string): TicketInput => ({ kind: "dip", amount, stop: "", takeProfit: "", trail: "", entry: "370", slippageBps: 100 });

test("the ticket refuses an amount below the per-order minimum on both sides", () => {
  assert.deepEqual(checkTicket(sell("0.009"), market).errors, ["Amount is below the per-order minimum of 0.01"]);
  assert.deepEqual(checkTicket(sell("0.01"), market).errors, []);
  assert.deepEqual(checkTicket(dip("4.99"), market).errors, ["Amount is below the per-order minimum of 5 USDG"]);
  assert.deepEqual(checkTicket(dip("5"), market).errors, []);
  // The above-the-limit message is unchanged.
  assert.match(checkTicket(sell("6"), market).errors.join(), /above the per-order limit of 5/);
});

test("the ticket shows a minimum with every digit it has, so a tiny minimum never reads as 0", () => {
  const tiny = { ...market, caps: { ...caps, sell: { ...caps.sell, minOrder: 12_345n * 10n ** 9n } } };
  assert.deepEqual(checkTicket(sell("0.00001"), tiny).errors, ["Amount is below the per-order minimum of 0.000012345"]);
});

test("a ticket on a market with a zero minimum or without caps takes any amount above zero", () => {
  const noMin = { ...market, caps: { ...caps, sell: { ...caps.sell, minOrder: 0n } } };
  assert.deepEqual(checkTicket(sell("0.000001"), noMin).errors, []);
  assert.deepEqual(checkTicket(sell("0.000001"), { ...market, caps: undefined }).errors, []);
});

const wrap = (cause: Error) =>
  new ContractFunctionExecutionError(cause as never, { abi: veilstopEscrowAbi, functionName: "getCaps", args: ["0x0000000000000000000000000000000000000001"], contractAddress: "0x0000000000000000000000000000000000000002" });

/** The bytes an escrow from before minOrder (v4) returns for getCaps: two fields per side. */
const legacyData = encodeAbiParameters(
  [{ type: "uint128" }, { type: "uint128" }, { type: "uint128" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
  [5n * 10n ** 18n, 50n * 10n ** 18n, 2_000n * 10n ** 6n, 20_000n * 10n ** 6n, 3n, 4n],
);

const decodeError = (data: `0x${string}`): Error => {
  try {
    decodeFunctionResult({ abi: veilstopEscrowAbi, functionName: "getCaps", data });
  } catch (error) {
    return error as Error;
  }
  throw new Error("decoded without an error");
};

test("the current ABI reads minOrder from getCaps", () => {
  const data = encodeFunctionResult({ abi: veilstopEscrowAbi, functionName: "getCaps", result: { sell: caps.sell, buy: caps.buy, openSell: 7n, openBuy: 8n } });
  const read = decodeFunctionResult({ abi: veilstopEscrowAbi, functionName: "getCaps", data });
  assert.equal(read.sell.minOrder, 10n ** 16n);
  assert.equal(read.buy.minOrder, 5n * 10n ** 6n);
  assert.equal(read.openBuy, 8n);
});

test("a getCaps answer from an escrow before minOrder is recognised and read with the old shape", () => {
  const short = wrap(decodeError(legacyData));
  assert.equal(isShortCapsResult(short), true);
  assert.equal(isMissingFunction(short), false, "an escrow with the old caps is not an escrow without caps");
  const old = decodeFunctionResult({ abi: legacyCapsAbi, functionName: "getCaps", data: legacyData });
  assert.equal(old.sell.maxOrder, 5n * 10n ** 18n);
  assert.equal(old.buy.maxOpen, 20_000n * 10n ** 6n);
  assert.equal(old.openBuy, 4n);
  // Even shorter data, for example a truncated answer, is a decode error too.
  assert.equal(isShortCapsResult(wrap(decodeError(`0x${legacyData.slice(2, 2 + 64 * 5)}`))), true);
});

test("readContract through viem fails on the old getCaps answer in the way isShortCapsResult expects", async () => {
  // A local transport that answers every eth_call with the old bytes, so no network is involved.
  const client = createPublicClient({
    transport: custom({ request: async ({ method }) => (method === "eth_call" ? legacyData : method === "eth_chainId" ? "0xb626" : null) }),
  });
  const args = { address: "0x0000000000000000000000000000000000000002", functionName: "getCaps", args: ["0x0000000000000000000000000000000000000001"] } as const;
  const failure = await client.readContract({ ...args, abi: veilstopEscrowAbi }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure, "the current ABI must not decode the old answer");
  assert.equal(isShortCapsResult(failure), true);
  assert.equal(isMissingFunction(failure), false);
  const old = await client.readContract({ ...args, abi: legacyCapsAbi });
  assert.equal(old.sell.maxOpen, 50n * 10n ** 18n);
  assert.equal(old.openSell, 3n);
});

test("an escrow without getCaps still reads as no caps, and other failures are not the old shape", () => {
  const emptyRevert = new ContractFunctionRevertedError({ abi: veilstopEscrowAbi, functionName: "getCaps", data: "0x", message: "execution reverted" });
  assert.equal(isMissingFunction(wrap(emptyRevert)), true);
  assert.equal(isShortCapsResult(wrap(emptyRevert)), false);
  const zeroData = new ContractFunctionZeroDataError({ functionName: "getCaps" });
  assert.equal(isMissingFunction(wrap(zeroData)), true);
  assert.equal(isShortCapsResult(wrap(zeroData)), false);
  const network = new HttpRequestError({ url: "https://rpc.testnet.chain.robinhood.com", status: 503 });
  assert.equal(isShortCapsResult(wrap(network)), false);
  assert.equal(isShortCapsResult(new Error("timeout")), false);
});

test("preflight stops an order whose sealed slippage is above the market's limit now", async () => {
  const { preflightProblem } = await import("../src/lib/preflight.ts");
  const state = { paused: false, enabled: true, maxSlippageBps: 300 };
  assert.match(preflightProblem(state, false, 10n ** 18n, 500) ?? "", /slippage limit is now 3%, below the 5% you picked/);
  assert.equal(preflightProblem(state, false, 10n ** 18n, 300), null);
  assert.equal(preflightProblem({ paused: false, enabled: true }, false, 10n ** 18n, 500), null, "an escrow read without the limit does not block");
});
