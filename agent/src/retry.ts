import { sanitize } from "@neardefi/shade-agent-js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RetryOptions {
  initialMs?: number;
  maxMs?: number;
  log?: (message: string, error: unknown) => void;
  /** Errors for which this returns true are thrown at once instead of retried. */
  fatal?: (error: unknown) => boolean;
}

/**
 * Runs a startup step until it succeeds, waiting 10 s after the first failure and doubling up to
 * 5 minutes. In a TEE a crash restarts the container under a new ephemeral agent account that the
 * sponsor has to fund again, so transient errors such as RPC rate limits must not escape.
 */
export async function withRetry<T>(label: string, step: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { initialMs = 10_000, maxMs = 300_000, log = (message, error) => console.error(message, sanitize(error)), fatal = () => false } = options;
  for (let delay = initialMs; ; delay = Math.min(delay * 2, maxMs)) {
    try {
      return await step();
    } catch (error) {
      if (fatal(error)) throw error;
      log(`${label} failed, retrying in ${Math.round(delay / 1000)} s:`, error);
    }
    await sleep(delay);
  }
}
