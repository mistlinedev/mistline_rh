// Which RPC endpoints the page reads through. A provider RPC (NEXT_PUBLIC_RPC_PROVIDER_URL) comes
// first and the chain's public RPC is the fallback, so a provider outage or quota only slows reads.
// Wallets never get the provider URL: they add the chain with its public RPC only (chain.ts).
// NEXT_PUBLIC_ROBINHOOD_RPC_URL still points the page at one RPC alone, for local fork tests, and
// scripts/check-rpc.mjs refuses it in a mainnet build.

export interface RpcEnv {
  /** NEXT_PUBLIC_ROBINHOOD_RPC_URL, a local fork for tests. */
  fork?: string;
  /** NEXT_PUBLIC_RPC_PROVIDER_URL, the provider RPC for page reads. */
  provider?: string;
  /** The chain's public RPC. */
  publicUrl: string;
}

/** The read endpoints in priority order, without duplicates. */
export function pageRpcUrls({ fork, provider, publicUrl }: RpcEnv): string[] {
  const f = fork?.trim();
  if (f) return [f];
  const p = provider?.trim();
  if (p && p.replace(/\/+$/, "") !== publicUrl.replace(/\/+$/, "")) return [p, publicUrl];
  return [publicUrl];
}
