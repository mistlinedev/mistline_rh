import { test } from "node:test";
import assert from "node:assert/strict";

import { ContractFunctionExecutionError, ContractFunctionRevertedError, ContractFunctionZeroDataError, HttpRequestError, encodeErrorResult } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { isMissingFunction, preflightProblem, type PreflightState } from "../src/lib/preflight.ts";

const caps = {
  sell: { maxOrder: 5n * 10n ** 18n, maxOpen: 50n * 10n ** 18n, minOrder: 0n },
  buy: { maxOrder: 2_000n * 10n ** 6n, maxOpen: 20_000n * 10n ** 6n, minOrder: 0n },
  openSell: 0n,
  openBuy: 0n,
};
const ok: PreflightState = { paused: false, enabled: true, caps };

test("preflight passes an order inside every limit and on an escrow without caps", () => {
  assert.equal(preflightProblem(ok, false, 10n ** 18n), null);
  assert.equal(preflightProblem(ok, true, 2_000n * 10n ** 6n), null);
  assert.equal(preflightProblem({ ...ok, caps: undefined }, false, 10n ** 30n), null);
});

test("preflight refuses what the escrow's _create would refuse", () => {
  assert.match(preflightProblem({ ...ok, paused: true }, false, 1n)!, /paused/);
  assert.match(preflightProblem({ ...ok, enabled: false }, false, 1n)!, /not enabled/);
  assert.match(preflightProblem(ok, false, 0n)!, /more than zero/);
  assert.match(preflightProblem(ok, false, 5n * 10n ** 18n + 1n)!, /per-order/);
  assert.match(preflightProblem({ ...ok, caps: { ...caps, openBuy: 19_000n * 10n ** 6n } }, true, 1_000n * 10n ** 6n + 1n)!, /open limit/);
  assert.equal(preflightProblem({ ...ok, caps: { ...caps, openBuy: 19_000n * 10n ** 6n } }, true, 1_000n * 10n ** 6n), null);
  assert.match(preflightProblem({ ...ok, caps: { ...caps, sell: { maxOrder: 0n, maxOpen: 0n, minOrder: 0n } } }, false, 1n)!, /no sell orders/);
  // The sides are separate: a closed sell side does not block a buy.
  assert.equal(preflightProblem({ ...ok, caps: { ...caps, sell: { maxOrder: 0n, maxOpen: 0n, minOrder: 0n } } }, true, 1n), null);
});

const wrap = (cause: Error) =>
  new ContractFunctionExecutionError(cause as never, { abi: veilstopEscrowAbi, functionName: "getCaps", args: ["0x0000000000000000000000000000000000000001"], contractAddress: "0x0000000000000000000000000000000000000002" });

test("only a missing getCaps counts as an escrow without caps", () => {
  const emptyRevert = new ContractFunctionRevertedError({ abi: veilstopEscrowAbi, functionName: "getCaps", data: "0x" });
  assert.equal(isMissingFunction(wrap(emptyRevert)), true);
  // The exact shape the Robinhood testnet node returns for getCaps on the v3 escrow.
  const live = new ContractFunctionRevertedError({ abi: veilstopEscrowAbi, functionName: "getCaps", data: "0x", message: "execution reverted" });
  assert.equal(live.reason, "execution reverted");
  assert.equal(isMissingFunction(wrap(live)), true);
  const zeroData = new ContractFunctionZeroDataError({ functionName: "getCaps" });
  assert.equal(isMissingFunction(wrap(zeroData)), true);

  const network = new HttpRequestError({ url: "https://rpc.testnet.chain.robinhood.com", status: 503 });
  assert.equal(isMissingFunction(wrap(network)), false);
  assert.equal(isMissingFunction(new Error("timeout")), false);
  const named = new ContractFunctionRevertedError({
    abi: veilstopEscrowAbi,
    functionName: "getCaps",
    data: encodeErrorResult({ abi: veilstopEscrowAbi, errorName: "MarketNotEnabled", args: ["0x0000000000000000000000000000000000000001"] }),
  });
  assert.equal(named.data?.errorName, "MarketNotEnabled");
  assert.equal(isMissingFunction(wrap(named)), false);
  const reason = new ContractFunctionRevertedError({ abi: veilstopEscrowAbi, functionName: "getCaps", message: "execution reverted: nope" });
  assert.equal(isMissingFunction(wrap(reason)), false);
});
