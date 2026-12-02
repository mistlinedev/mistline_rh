/**
 * True for failures that say nothing about the request: rate limits, server errors, timeouts and
 * network errors. near-js providers put the HTTP status in `cause`.
 */
export function isTransportError(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (typeof cause === "number") return cause === 408 || cause === 429 || cause >= 500;
  return /fetch failed|Failed to fetch|FetchError|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|Rate limits exceeded/i.test(
    String(error),
  );
}

type Sender = (method: string, params: unknown) => Promise<unknown>;

/**
 * Returns the first provider with its sendJsonRpc spread over all of them: on a transport error
 * the call moves to the next URL, and the URL that answered serves the next call. Any other error,
 * such as AccountDoesNotExist or a failed transaction, is an answer about the request and is
 * thrown as is. near-js FailoverRpcProvider switches on every error and then throws
 * RetriesExceeded, which hides AccountDoesNotExist from shade-agent-js's balance check.
 * Works for both near-api-js 7 and @near-js/providers 2.5.1, whose methods all go through
 * this.sendJsonRpc.
 */
export function withRpcFailover<P extends object>(providers: P[]): P {
  if (providers.length === 0) throw new Error("no RPC providers");
  const sends: Sender[] = providers.map((p) => (p as unknown as { sendJsonRpc: Sender }).sendJsonRpc.bind(p));
  let current = 0;
  (providers[0] as unknown as { sendJsonRpc: Sender }).sendJsonRpc = async (method, params) => {
    let last: unknown;
    for (let i = 0; i < sends.length; i++) {
      const index = (current + i) % sends.length;
      try {
        const result = await sends[index](method, params);
        current = index;
        return result;
      } catch (error) {
        if (!isTransportError(error)) throw error;
        last = error;
      }
    }
    throw last;
  };
  return providers[0];
}
