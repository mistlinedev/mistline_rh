// `--market <SYMBOL>` for the ops scripts that act on one market. The market defaults to TSLA, the
// first one deployed, so the older commands keep working unchanged.

/** Takes `--market <SYMBOL>` out of the arguments and returns the symbol (upper case) and the rest. */
export function marketArg(argv: readonly string[]): { symbol: string; args: string[] } {
  const args = [...argv];
  const i = args.indexOf("--market");
  if (i === -1) return { symbol: "TSLA", args };
  const symbol = args[i + 1];
  if (!symbol || symbol.startsWith("--")) throw new Error("--market needs a symbol, for example --market AMZN");
  args.splice(i, 2);
  return { symbol: symbol.toUpperCase(), args };
}

/** The deployment's market for `symbol`, or an error that lists the markets there are. */
export function pickMarket<M>(markets: Record<string, M>, symbol: string): M {
  const m = markets[symbol];
  if (!m) throw new Error(`no ${symbol} market in the deployment, markets: ${Object.keys(markets).join(", ")}`);
  return m;
}
