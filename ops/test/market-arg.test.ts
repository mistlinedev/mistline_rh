import { test } from "node:test";
import assert from "node:assert/strict";

import { marketArg, pickMarket } from "../src/market-arg.ts";

test("--market is taken out of the arguments wherever it sits, and TSLA is the default", () => {
  assert.deepEqual(marketArg(["stop", "418", "0.1"]), { symbol: "TSLA", args: ["stop", "418", "0.1"] });
  assert.deepEqual(marketArg(["--market", "amzn", "stop", "250", "1"]), { symbol: "AMZN", args: ["stop", "250", "1"] });
  assert.deepEqual(marketArg(["255", "--market", "PLTR", "--no-pool"]), { symbol: "PLTR", args: ["255", "--no-pool"] });
});

test("--market without a symbol and an unknown market are refused", () => {
  assert.throws(() => marketArg(["mainnet", "--market"]), /needs a symbol/);
  assert.throws(() => marketArg(["--market", "--no-pool"]), /needs a symbol/);
  assert.throws(() => pickMarket({ TSLA: 1, AMZN: 2 }, "NFLX"), /no NFLX market in the deployment, markets: TSLA, AMZN/);
  assert.equal(pickMarket({ TSLA: 1, AMZN: 2 }, "AMZN"), 2);
});
