// The chain a mainnet build talks to (synced deployment on chain 4663). No faucet.
import { robinhoodMainnet } from "@veilstop/shared";

import type { ActiveChain } from "../network.ts";

export const active: ActiveChain = { chain: robinhoodMainnet };
