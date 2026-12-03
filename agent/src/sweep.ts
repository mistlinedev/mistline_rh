// Clean shutdown of a TEE agent: stop filling, leave the registry, and hand the account's NEAR back
// to the sponsor. The agent account's key exists only in this process, so after a crash its balance
// is lost. On a clean stop (docker stop, a graceful CVM shutdown) the agent removes itself from the
// agent contract, which refunds the registration deposit, and deletes its own account with the
// sponsor as beneficiary, so the sponsor gets back everything but the gas the agent burned.

export interface SweepOptions {
  /** Stops the trigger loop and every timer, resolving once no fill is in flight. */
  stop: () => Promise<void>;
  /** unregister_agent on the agent contract. Fails on a contract without it, which is fine. */
  unregister: () => Promise<void>;
  /** Deletes the agent account with the sponsor as beneficiary. */
  deleteAccount: () => Promise<void>;
  log?: (line: string) => void;
}

export interface SweepResult {
  unregistered: boolean;
  deleted: boolean;
}

const short = (error: unknown) => (error instanceof Error ? error.message.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 160) : "unknown");

/**
 * Runs the shutdown steps in order. The account is deleted even when unregister fails (an older
 * contract, or the owner already removed the agent), since the NEAR on it is lost otherwise, and the
 * entry left behind can be pruned once it is invalid. Never throws.
 */
export async function sweep(o: SweepOptions): Promise<SweepResult> {
  const log = o.log ?? console.log;
  const result: SweepResult = { unregistered: false, deleted: false };
  try {
    await o.stop();
  } catch (error) {
    log(`Shutdown: stopping the loop failed: ${short(error)}`);
  }
  try {
    await o.unregister();
    result.unregistered = true;
    log("Shutdown: agent removed itself from the agent contract");
  } catch (error) {
    log(`Shutdown: unregister_agent failed: ${short(error)}`);
  }
  try {
    await o.deleteAccount();
    result.deleted = true;
    log("Shutdown: agent account deleted, its NEAR went back to the sponsor");
  } catch (error) {
    log(`Shutdown: deleting the agent account failed: ${short(error)}`);
  }
  return result;
}

/** Resolves with `run()` or with `fallback` after `ms`, whichever comes first. */
export async function withDeadline<T>(run: () => Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([run(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface StopCvmOptions {
  /** Asks the host for a graceful shutdown (ACPI), which sends SIGTERM to the agent. */
  shutdown: () => Promise<void>;
  /** The CVM's state as the host reports it, for example "running" or "stopped". */
  state: () => Promise<string | undefined>;
  /** Deletes the CVM. */
  remove: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** How long to wait for the graceful shutdown before deleting anyway. */
  timeoutMs?: number;
  pollMs?: number;
}

const STOPPED = /^(stopped|exited|terminated|shutdown|off)$/i;

/**
 * Shuts the CVM down gracefully so the agent can sweep, waits until it reports stopped (or the
 * timeout), then deletes it. A failed shutdown request still deletes, as before. Returns whether the
 * graceful stop was seen.
 */
export async function stopThenDelete(o: StopCvmOptions): Promise<boolean> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = o.now ?? Date.now;
  const log = o.log ?? console.log;
  const timeoutMs = o.timeoutMs ?? 180_000;
  const pollMs = o.pollMs ?? 5_000;
  let graceful = false;
  try {
    await o.shutdown();
    log("asked the CVM to shut down, the agent sweeps its NEAR back to the sponsor");
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const state = await o.state().catch(() => undefined);
      if (state && STOPPED.test(state)) {
        graceful = true;
        break;
      }
      await sleep(pollMs);
    }
    if (!graceful) log(`the CVM did not report stopped within ${Math.round(timeoutMs / 1000)} s, deleting anyway`);
  } catch (error) {
    log(`graceful shutdown failed (${short(error)}), deleting anyway`);
  }
  await o.remove();
  return graceful;
}
