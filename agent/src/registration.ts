/** The agent contract's attestation window when valid_until_ms cannot be read (7 days on testnet). */
const DEFAULT_WINDOW_MS = 7 * 24 * 3_600_000;
/** A forced registration right after a successful one is skipped: the error came from an older send. */
const MIN_GAP_MS = 60_000;

export interface RenewalOptions {
  /** One registration attempt: fund the account when low, then register_agent. */
  register: () => Promise<void>;
  /** valid_until_ms of this agent on the agent contract, or undefined when unknown. */
  validUntil: () => Promise<number | undefined>;
  now?: () => number;
  /** Runs `run` after `ms` and returns a cancel function. */
  schedule?: (run: () => Promise<void>, ms: number) => () => void;
  log?: (line: string) => void;
  /** Attestation window assumed when valid_until_ms cannot be read. */
  windowMs?: number;
  /** First wait after a failed attempt, doubled per failure up to maxRetryMs. */
  retryMs?: number;
  maxRetryMs?: number;
}

/** Public numbers for /status. */
export interface RenewalStatus {
  validUntil: string | null;
  nextAttemptAt: string | null;
  failures: number;
  lastError: string | null;
}

const defaultSchedule = (run: () => Promise<void>, ms: number) => {
  const timer = setTimeout(() => void run(), ms);
  return () => clearTimeout(timer);
};

/**
 * Keeps the agent registered. A registration is renewed at half of what is left of its attestation
 * window, a failed attempt is retried with a growing wait (one minute doubling to an hour, so a week
 * long window leaves days of retries), and renewNow registers again at once when the agent contract
 * says the agent is not registered or no longer valid.
 */
export class Renewal {
  readonly #o: Required<RenewalOptions>;
  #cancel: (() => void) | undefined;
  #busy = false;
  #stopped = false;
  #running: Promise<void> | undefined;
  #lastSuccess = 0;
  readonly status: RenewalStatus = { validUntil: null, nextAttemptAt: null, failures: 0, lastError: null };

  constructor(options: RenewalOptions) {
    this.#o = { now: Date.now, schedule: defaultSchedule, log: console.log, windowMs: DEFAULT_WINDOW_MS, retryMs: 60_000, maxRetryMs: 3_600_000, ...options };
  }

  /** Starts the schedule right after the registration at boot. */
  async start(): Promise<void> {
    await this.#registered();
  }

  /**
   * Cancels the next attempt and refuses every later one (clean shutdown). Resolves once an attempt
   * in flight has settled, so a register_agent sent before the stop cannot land after the sweep's
   * unregister_agent and list the agent again.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
    this.status.nextAttemptAt = null;
    await this.#running?.catch(() => undefined);
  }

  /** Registers again now, unless an attempt runs, failures are backing off, or the last success was a minute ago. */
  async renewNow(): Promise<void> {
    if (this.#busy || this.status.failures > 0 || this.#o.now() - this.#lastSuccess < MIN_GAP_MS) return;
    await this.#attempt();
  }

  async #attempt(): Promise<void> {
    if (this.#busy || this.#stopped) return;
    this.#busy = true;
    this.#cancel?.();
    try {
      this.#running = this.#o.register();
      await this.#running;
    } catch (error) {
      this.status.failures++;
      this.status.lastError = error instanceof Error ? error.message.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 160) : "unknown";
      const wait = Math.min(this.#o.retryMs * 2 ** (this.status.failures - 1), this.#o.maxRetryMs);
      this.#o.log(`Registration failed, retrying in ${Math.round(wait / 1000)} s: ${this.status.lastError}`);
      this.#at(wait);
      return;
    } finally {
      this.#busy = false;
      this.#running = undefined;
    }
    this.#o.log("Agent registered again");
    await this.#registered();
  }

  /** After a successful registration: next attempt at half of what is left of the window. */
  async #registered(): Promise<void> {
    const now = this.#o.now();
    this.#lastSuccess = now;
    this.status.failures = 0;
    this.status.lastError = null;
    let until: number | undefined;
    try {
      until = await this.#o.validUntil();
    } catch {
      until = undefined;
    }
    if (until === undefined || !Number.isFinite(until) || until <= now) until = now + this.#o.windowMs;
    this.status.validUntil = new Date(until).toISOString();
    this.#at(Math.max(MIN_GAP_MS, Math.floor((until - now) / 2)));
  }

  #at(ms: number): void {
    this.#cancel?.();
    if (this.#stopped) return;
    this.status.nextAttemptAt = new Date(this.#o.now() + ms).toISOString();
    this.#cancel = this.#o.schedule(() => this.#attempt(), ms);
  }
}
