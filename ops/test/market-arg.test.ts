import { test } from "node:test";
import assert from "node:assert/strict";

import { jumpBps, marketArg, pickMarket, resolveSymbol } from "../src/market-arg.ts";

test("--market is taken out of the arguments wherever it sits", () => {
  assert.deepEqual(marketArg(["stop", "418", "0.1"]), { args: ["stop", "418", "0.1"] });
  assert.deepEqual(marketArg(["--market", "amzn", "stop", "250", "1"]), { symbol: "AMZN", args: ["stop", "250", "1"] });
  assert.deepEqual(marketArg(["255", "--market", "PLTR", "--no-pool"]), { symbol: "PLTR", args: ["255", "--no-pool"] });
});

test("--market without a symbol and an unknown market are refused", () => {
  assert.throws(() => marketArg(["mainnet", "--market"]), /needs a symbol/);
  assert.throws(() => marketArg(["--market", "--no-pool"]), /needs a symbol/);
  assert.throws(() => pickMarket({ TSLA: 1, AMZN: 2 }, "NFLX"), /no NFLX market in the deployment, markets: TSLA, AMZN/);
  assert.equal(pickMarket({ TSLA: 1, AMZN: 2 }, "AMZN"), 2);
});

test("with one market the flag is optional, with several it is required", () => {
  assert.equal(resolveSymbol({ TSLA: 1 }, undefined), "TSLA");
  assert.equal(resolveSymbol({ TSLA: 1, AMZN: 2 }, "AMZN"), "AMZN");
  assert.throws(() => resolveSymbol({ TSLA: 1, AMZN: 2, AMD: 3 }, undefined), /--market is required, the deployment has 3 markets: TSLA, AMZN, AMD/);
});

test("jumpBps measures a price move against the price before it", () => {
  assert.equal(jumpBps(420_00000000n, 454_00000000n), 809n);
  assert.equal(jumpBps(420_00000000n, 399_00000000n), 500n);
  assert.equal(jumpBps(0n, 1n), 10_000n);
});
