/** How long /status answers are reused, so a request flood cannot reach NEAR or the Robinhood RPC. */
export const STATUS_CACHE_MS = 15_000;

/**
 * Wraps an async producer so it runs at most once per `ttlMs`. Callers that arrive while a run is in
 * flight share it. A failed run is not cached, the next caller tries again.
 */
export function cachedAsync<T>(produce: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let cached: { at: number; value: T } | undefined;
  let inFlight: Promise<T> | undefined;
  return () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    inFlight ??= produce()
      .then((value) => {
        cached = { at: now(), value };
        return value;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}
