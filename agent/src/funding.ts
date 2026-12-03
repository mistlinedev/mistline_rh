// NEAR on the agent's own account. The agent account is ephemeral: its key lives only in the TEE, so
// whatever the account holds when the CVM dies without a clean shutdown is lost. The sponsor
// therefore keeps the account small and tops it up as it spends, instead of paying 1.5 NEAR up front.
//
// What one boot costs (testnet, 2026-12-02, agent 303885d6...): register_agent burns 0.0203 NEAR
// (210 TGas) plus the 0.005 NEAR storage deposit, request_order_key 0.0019 per key version,
// set_order_public_key 0.0003 per version, request_signature 0.0011 per fill. The implicit account
// itself locks 0.0018 NEAR for its 182 bytes. Every call attaches 300 TGas, which NEAR reserves at
// a pessimistic gas price, not the current one, and refunds after the call: a register_agent with
// 300 TGas and the 0.005 deposit needed 0.3063 NEAR on the account at 0.1 Gyocto per gas
// (testnet, 2026-12-03, a boot funded with 0.25 failed NotEnoughBalance until topped up). So the
// balance must stay above one such reservation, or every call fails before the floor is reached.

/** The balance one 300 TGas call needs on the account, measured on testnet 2026-12-03. */
export const CALL_RESERVATION_NEAR = 0.307;
/** NEAR the account is topped up to. Default for AGENT_FUND_NEAR. */
export const DEFAULT_TARGET_NEAR = 0.5;
/** Below this balance the account is topped up. One 300 TGas reservation plus a margin. */
export const DEFAULT_FLOOR_NEAR = 0.35;
/** How often the balance is checked between registrations. */
export const CHECK_INTERVAL_MS = 120_000;

export interface FundingOptions {
  /** The agent account's balance in NEAR, 0 when the account does not exist yet. */
  balance: () => Promise<number>;
  /** Moves `near` NEAR from the sponsor to the agent account. */
  fund: (near: number) => Promise<void>;
  targetNear?: number;
  floorNear?: number;
  log?: (line: string) => void;
}

/** Public numbers for /status: health only, nothing about orders. */
export interface FundingStatus {
  balanceNear: number | null;
  topUps: number;
  fundedNear: number;
  lastError: string | null;
}

/** Validated target and floor. Throws on a floor at or above the target, or on values out of range. */
export function fundingLevels(targetNear = DEFAULT_TARGET_NEAR, floorNear = DEFAULT_FLOOR_NEAR): { targetNear: number; floorNear: number } {
  if (!Number.isFinite(targetNear) || targetNear <= 0 || targetNear > 5) throw new Error(`AGENT_FUND_NEAR must be above 0 and at most 5, got ${targetNear}`);
  if (!Number.isFinite(floorNear) || floorNear <= 0 || floorNear >= targetNear) {
    throw new Error(`AGENT_FLOOR_NEAR must be above 0 and below AGENT_FUND_NEAR (${targetNear}), got ${floorNear}`);
  }
  return { targetNear, floorNear };
}

/** The top-up that brings `balance` back to `target`, rounded up to 0.001 NEAR, or 0 at or above `floor`. */
export function topUpAmount(balance: number, targetNear: number, floorNear: number): number {
  if (!Number.isFinite(balance) || balance >= floorNear) return 0;
  // The small epsilon keeps float noise (0.25 - 0.05 is 0.2000000000000000x) from adding 0.001.
  return Math.ceil((targetNear - Math.max(0, balance)) * 1000 - 1e-6) / 1000;
}

/**
 * Keeps the agent account between the floor and the target. `ensure` runs before every registration
 * and on a timer, and overlapping calls share one check, so two triggers never fund twice.
 */
export class Funding {
  readonly #o: Required<FundingOptions>;
  #inflight: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  readonly status: FundingStatus = { balanceNear: null, topUps: 0, fundedNear: 0, lastError: null };

  constructor(options: FundingOptions) {
    const levels = fundingLevels(options.targetNear, options.floorNear);
    this.#o = { log: console.log, ...options, ...levels };
  }

  get targetNear(): number {
    return this.#o.targetNear;
  }

  get floorNear(): number {
    return this.#o.floorNear;
  }

  /** Tops the account up when it is below the floor. Throws when the balance read or the transfer fails. */
  ensure(): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("funding stopped for shutdown"));
    this.#inflight ??= this.#ensure().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #ensure(): Promise<void> {
    try {
      const balance = await this.#o.balance();
      this.status.balanceNear = balance;
      const amount = topUpAmount(balance, this.#o.targetNear, this.#o.floorNear);
      if (amount > 0) {
        await this.#o.fund(amount);
        this.status.topUps++;
        this.status.fundedNear = Math.round((this.status.fundedNear + amount) * 1000) / 1000;
        this.status.balanceNear = balance + amount;
        this.#o.log(`Agent account topped up by ${amount} NEAR (balance was ${balance.toFixed(4)})`);
      }
      this.status.lastError = null;
    } catch (error) {
      this.status.lastError = error instanceof Error ? error.message.split("\n")[0].replace(/https?:\/\/\S+/g, "<url>").slice(0, 160) : "unknown";
      throw error;
    }
  }

  /** Checks every `intervalMs` and returns a stop function. A failed check is logged and retried on the next one. */
  every(intervalMs = CHECK_INTERVAL_MS): () => void {
    clearInterval(this.#timer);
    const timer = setInterval(() => {
      this.ensure().catch(() => this.#o.log(`Funding check failed: ${this.status.lastError}`));
    }, intervalMs);
    timer.unref();
    this.#timer = timer;
    return () => clearInterval(timer);
  }

  /**
   * Clean shutdown: stops the timer, refuses every later check and resolves once a check in flight
   * has settled. A sponsor transfer still in flight when the account is deleted would land after the
   * delete and create the implicit account again, and that NEAR would be lost.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#inflight?.catch(() => undefined);
  }
}
