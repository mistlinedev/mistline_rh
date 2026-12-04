// The chain a testnet build talks to. next.config.ts aliases @veilstop/active-chain here unless the
// synced deployment is on Robinhood Chain mainnet.
import { robinhoodTestnet } from "@veilstop/shared";

import type { ActiveChain } from "../network.ts";

export const active: ActiveChain = {
  chain: robinhoodTestnet,
  testFunds: { url: "https://faucet.testnet.chain.robinhood.com", name: "Robinhood Chain faucet", perDay: 5 },
};
