// Prints what an execute transaction revealed and the prices the escrow used.
//   npm run execution -- <tx hash>
import { formatUnits, parseEventLogs, type Hex } from "viem";
import { veilstopEscrowAbi } from "@veilstop/shared";

import { publicClient } from "../src/env.ts";

const hash = process.argv[2] as Hex | undefined;
if (!hash) {
  console.error("usage: npm run execution -- <tx hash>");
  process.exit(1);
}
const receipt = await publicClient.getTransactionReceipt({ hash });
const tx = await publicClient.getTransaction({ hash });
console.log(`status ${receipt.status}, from ${tx.from}, block ${receipt.blockNumber}, gas ${receipt.gasUsed}`);
for (const e of parseEventLogs({ abi: veilstopEscrowAbi, eventName: "OrderExecuted", logs: receipt.logs })) {
  const { orderId, params, report } = e.args;
  const buy = params.kind === 3 || params.kind === 4;
  if (params.kind === 2) {
    console.log(`order ${orderId}: trailing stop ${params.trailBps / 100}%, slippage ${params.slippageBps} bps`);
    console.log(`peak round ${report.peakRoundId} at ${formatUnits(report.peakPrice, 8)}`);
  } else {
    console.log(`order ${orderId}: kind ${params.kind}, trigger ${formatUnits(params.triggerPrice, 8)}, slippage ${params.slippageBps} bps`);
  }
  const unit = buy ? { decimals: 18, symbol: "TSLA" } : { decimals: 6, symbol: "USDG" };
  console.log(`feed ${formatUnits(report.feedPrice, 8)}, pool ${formatUnits(report.poolPrice, 8)}, minOut ${formatUnits(report.minOut, unit.decimals)}, out ${formatUnits(report.amountOut, unit.decimals)} ${unit.symbol}`);
}
