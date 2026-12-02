import { getAddress, type Address } from "viem";

/** One Stock Token market of a deployment. */
export interface MarketDeployment {
  symbol: string;
  token: Address;
  feed: Address;
  pool: Address;
  fee: number;
  stockIsToken0: boolean;
  /** Testnet only: the mainnet Chainlink feed whose answers the testnet feed mirrors. */
  mainnetFeed?: Address;
}

/**
 * Addresses of one Veilstop deployment, written by `ops/scripts/deploy-testnet.ts` to
 * `deployments/<network>.json` and read by the agent and the web app.
 */
export interface Deployment {
  network: string;
  chainId: number;
  deployer: Address;
  agent: Address;
  usdg: Address;
  escrow: Address;
  escrowBlock: string;
  multicall3: Address;
  uniswapV3Factory?: Address;
  poolOperator?: Address;
  markets: Record<string, MarketDeployment>;
}

/** Throws unless `value` is a complete deployment. Checksums every address. */
export function parseDeployment(value: unknown): Deployment {
  const d = value as Record<string, any>;
  const addr = (v: unknown, name: string): Address => {
    if (typeof v !== "string") throw new Error(`deployment ${name} missing`);
    return getAddress(v);
  };
  if (!d || typeof d !== "object" || !Number.isInteger(d.chainId)) throw new Error("deployment chainId missing");
  if (typeof d.escrowBlock !== "string" || !/^[0-9]+$/.test(d.escrowBlock)) throw new Error("deployment escrowBlock missing");
  const markets: Record<string, MarketDeployment> = {};
  for (const [symbol, m] of Object.entries((d.markets ?? {}) as Record<string, any>)) {
    markets[symbol] = {
      symbol,
      token: addr(m.token, `${symbol}.token`),
      feed: addr(m.feed, `${symbol}.feed`),
      pool: addr(m.pool, `${symbol}.pool`),
      fee: Number(m.fee),
      stockIsToken0: Boolean(m.stockIsToken0),
      ...(m.mainnetFeed ? { mainnetFeed: addr(m.mainnetFeed, `${symbol}.mainnetFeed`) } : {}),
    };
  }
  if (Object.keys(markets).length === 0) throw new Error("deployment has no markets");
  return {
    network: String(d.network),
    chainId: d.chainId,
    deployer: addr(d.deployer, "deployer"),
    agent: addr(d.agent, "agent"),
    usdg: addr(d.usdg, "usdg"),
    escrow: addr(d.escrow, "escrow"),
    escrowBlock: d.escrowBlock,
    multicall3: addr(d.multicall3, "multicall3"),
    ...(d.uniswapV3Factory ? { uniswapV3Factory: addr(d.uniswapV3Factory, "uniswapV3Factory") } : {}),
    ...(d.poolOperator ? { poolOperator: addr(d.poolOperator, "poolOperator") } : {}),
    markets,
  };
}
