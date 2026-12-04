// Imported first by deploy-tee.ts, before src/config.ts reads the environment: turns
// `--network <name>` into NEAR_NETWORK and DEPLOYMENT_FILE and removes it from process.argv.
import { fileURLToPath } from "node:url";

import { networkEnv, splitNetworkFlag } from "./tee-network.ts";

const { args, network } = splitNetworkFlag(process.argv.slice(2));
process.argv.splice(2, process.argv.length, ...args);
Object.assign(process.env, networkEnv(network, process.env, fileURLToPath(new URL("../../", import.meta.url))));
