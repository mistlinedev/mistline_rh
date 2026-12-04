// Rules for the RPC a build bakes into the page (scripts/check-rpc.mjs runs them before next build).
// A mainnet build may run on the chain's public RPC alone (decided 2026-12-03 for the beta: a provider
// key in the page bundle is public anyway) and must not use a fork override.
// Any build with a provider RPC checks that it serves the deployment's chain. Messages name only the
// provider's host, because the rest of the URL usually carries the provider key.

export const MAINNET_CHAIN_ID = 4663;
export const PUBLIC_RPCS = {
  4663: "https://rpc.mainnet.chain.robinhood.com",
  46630: "https://rpc.testnet.chain.robinhood.com",
};

/** The host of a URL for messages, never its path or query. */
export function hostOf(url) {
  try {
    return new URL(url).host || "(no host)";
  } catch {
    return "(not a URL)";
  }
}

/** Asks `url` for eth_chainId. Answers the number, or throws. */
export async function readChainId(url, { fetch: send = fetch, timeoutMs = 10_000 } = {}) {
  const res = await send(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (typeof body?.result !== "string" || !/^0x[0-9a-f]+$/i.test(body.result)) throw new Error("no chain id in the answer");
  return Number.parseInt(body.result, 16);
}

/**
 * Checks the build's RPC settings. `chainId` is the deployment's chain, `provider` is
 * NEXT_PUBLIC_RPC_PROVIDER_URL and `fork` is NEXT_PUBLIC_ROBINHOOD_RPC_URL. Answers the problems that
 * must stop the build and notes to print.
 */
export async function checkRpc({ chainId, provider, fork, fetch: send = fetch, timeoutMs = 10_000 }) {
  const problems = [];
  const notes = [];
  const mainnet = chainId === MAINNET_CHAIN_ID;
  const p = provider?.trim() ?? "";
  const f = fork?.trim() ?? "";
  if (!Number.isInteger(chainId)) return { problems: ["the deployment has no chain id, run npm run sync"], notes };

  if (f) {
    if (mainnet) problems.push(`NEXT_PUBLIC_ROBINHOOD_RPC_URL is set (${hostOf(f)}), a mainnet build must not read through a fork override`);
    else notes.push(`page reads go to the fork override ${hostOf(f)} only`);
  }

  if (!p) {
    notes.push(mainnet ? "no provider RPC, mainnet page reads use the public RPC only (fine for the beta, add a domain-restricted provider key when traffic grows)" : "no provider RPC, page reads use the public RPC");
    return { problems, notes };
  }

  let url;
  try {
    url = new URL(p);
  } catch {
    problems.push("NEXT_PUBLIC_RPC_PROVIDER_URL is not a URL");
    return { problems, notes };
  }
  if (url.protocol !== "https:" && (mainnet || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    problems.push(`the provider RPC ${hostOf(p)} is not https`);
  }
  const publicUrl = PUBLIC_RPCS[chainId];
  if (publicUrl && url.host === new URL(publicUrl).host) {
    problems.push(`NEXT_PUBLIC_RPC_PROVIDER_URL is the public RPC ${url.host}, set the provider's URL`);
  }

  try {
    const served = await readChainId(p, { fetch: send, timeoutMs });
    if (served !== chainId) problems.push(`the provider RPC ${hostOf(p)} serves chain ${served}, the deployment is on chain ${chainId}`);
    else notes.push(`provider RPC ${hostOf(p)} serves chain ${served}, public RPC is the fallback`);
  } catch (e) {
    problems.push(`could not read the chain id from the provider RPC ${hostOf(p)} (${e instanceof Error ? e.message : "error"})`);
  }
  return { problems, notes };
}
