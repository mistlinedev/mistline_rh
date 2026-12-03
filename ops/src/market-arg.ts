// `--market <SYMBOL>` for the ops scripts that act on one market. With one market in the deployment
// the flag can be left out. With several it is required, so a price or an order meant for one market
// never lands on another by default (review V6-08).

/** Takes `--market <SYMBOL>` out of the arguments and returns the symbol (upper case, if given) and the rest. */
export function marketArg(argv: readonly string[]): { symbol?: string; args: string[] } {
  const args = [...argv];
  const i = args.indexOf("--market");
  if (i === -1) return { args };
  const symbol = args[i + 1];
  if (!symbol || symbol.startsWith("--")) throw new Error("--market needs a symbol, for example --market AMZN");
  args.splice(i, 2);
  return { symbol: symbol.toUpperCase(), args };
}

/** The symbol to act on: the one given, or the only market of the deployment. */
export function resolveSymbol(markets: Record<string, unknown>, symbol: string | undefined): string {
  const symbols = Object.keys(markets);
  if (symbol !== undefined) return symbol;
  if (symbols.length === 1) return symbols[0];
  throw new Error(`--market is required, the deployment has ${symbols.length} markets: ${symbols.join(", ")}`);
}

/** The deployment's market for `symbol`, or an error that lists the markets there are. */
export function pickMarket<M>(markets: Record<string, M>, symbol: string): M {
  const m = markets[symbol];
  if (!m) throw new Error(`no ${symbol} market in the deployment, markets: ${Object.keys(markets).join(", ")}`);
  return m;
}

/** Basis points between two prices, of the first. */
export function jumpBps(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 10_000n;
  const diff = to > from ? to - from : from - to;
  return (diff * 10_000n) / from;
}
