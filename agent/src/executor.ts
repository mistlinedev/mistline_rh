import { BaseError, ContractFunctionRevertedError, encodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import { KIND_TRAILING_STOP, veilstopEscrowAbi } from "@veilstop/shared";

import type { LegSecret, TrackedOrder } from "./decide.ts";

/** One transaction with an explicit nonce and gas limit. */
export interface TxRequest {
  to: Address;
  data: Hex;
  nonce: number;
  gas: bigint;
}

/** Gets one transaction signed through the agent contract (one NEAR signature) and returns it serialized, not sent. */
export type SignTx = (request: TxRequest) => Promise<Hex>;
/** Broadcasts a signed transaction and returns its hash. */
export type BroadcastTx = (signed: Hex) => Promise<Hex>;

/** request_signature refused because the agent contract's hourly budget is spent (veilstop.rs). */
const BUDGET_USED_UP = /Signature budget for this hour is used up/;
/** The agent contract no longer accepts this agent (require_valid_agent in helpers.rs). */
const AGENT_INVALID = /Agent not registered|Invalid agent/;
const HOUR_MS = 3_600_000;
/** Shortest pause of all sends, so a wrong reset time cannot make the agent retry in a tight loop. */
const MIN_PAUSE_MS = 5_000;
/** Pause of all sends while the agent registers again. */
const REGISTRATION_PAUSE_MS = 60_000;

export interface ExecutorOptions {
  client: Pick<PublicClient, "simulateContract" | "estimateGas" | "getTransactionCount" | "waitForTransactionReceipt">;
  sign: SignTx;
  broadcast: BroadcastTx;
  from: Address;
  escrow: Address;
  now?: () => number;
  /** First wait after a failure that spent a signature or a send, doubled per failure up to maxBackoffMs. */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Flat wait after a failed simulation, which costs no signature. */
  simulationRetryMs?: number;
  /** When the agent contract's signature window resets, in ms, from get_signature_budget. */
  budgetResetAt?: () => Promise<number | undefined>;
  /** Called when the agent contract answers that this agent is not registered or not valid. */
  onAgentInvalid?: () => void;
}

export type ExecuteResult =
  | { status: "executed"; hash: Hex }
  | { status: "skipped"; why: "done" | "backoff" | "paused" }
  | { status: "paused"; why: string; until: number }
  | { status: "failed"; why: string; hash?: Hex };

/** Error name only. Revert arguments can contain the trigger price, so they are never logged. */
export function errorName(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? revert.signature ?? "revert";
    return error.name;
  }
  return error instanceof Error ? error.name : "unknown";
}

/** Message text of an error, its fields and its causes, to match agent contract panics. Never logged. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let e: unknown = error;
  for (let depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    parts.push(e instanceof Error ? e.message : String(e));
    try {
      // near-api-js puts the panic of a failed receipt in fields such as `kind` or `type`.
      parts.push(JSON.stringify(e, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)) ?? "");
    } catch {
      // Circular or exotic fields, the message above has to do.
    }
    e = (e as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

/**
 * Sends execute transactions one at a time. Each order is executed at most once by this process:
 * a confirmed fill is remembered. A failed simulation costs no signature, so it only waits a flat
 * simulationRetryMs. Failures that spent a signature or a send back off exponentially, so a stuck
 * order cannot burn the agent contract's signature budget. Every transaction is simulated with
 * eth_call before the signature and again before the broadcast, and is dropped unsent when the
 * second simulation fails. Nonces are tracked locally, an unsent nonce is used again, and the nonce
 * is resynced after a broadcast error or a lost receipt. A used up signature budget pauses every
 * send until the window resets, without counting as an order failure.
 */
export class Executor {
  readonly #o: Required<Omit<ExecutorOptions, "budgetResetAt" | "onAgentInvalid">> & Pick<ExecutorOptions, "budgetResetAt" | "onAgentInvalid">;
  readonly #done = new Set<bigint>();
  /** Per order: failures that spent a signature or a send, when the next attempt may run, and when the last one was spent. */
  readonly #failures = new Map<bigint, { count: number; retryAt: number; spentAt?: number }>();
  /** Times of the signatures this process got in the last hour, to estimate the window when the budget view fails. */
  readonly #signedAt: number[] = [];
  #pausedUntil = 0;
  #nonce: number | undefined;
  stats = { executed: 0, failed: 0 };

  constructor(options: ExecutorOptions) {
    this.#o = { now: Date.now, backoffMs: 15_000, maxBackoffMs: 15 * 60_000, simulationRetryMs: 5_000, ...options };
  }

  /** Until when every send waits (ms), or undefined when sends are not paused. */
  get pausedUntil(): number | undefined {
    return this.#o.now() < this.#pausedUntil ? this.#pausedUntil : undefined;
  }

  /** False when execute would return at once without a read: order done, in backoff, or sends paused. */
  ready(id: bigint): boolean {
    if (this.#done.has(id) || this.pausedUntil !== undefined) return false;
    const failure = this.#failures.get(id);
    return !failure || this.#o.now() >= failure.retryAt;
  }

  /** Executes one leg. A trailing stop leg needs the peak round the decision picked. */
  async execute(order: TrackedOrder, leg: LegSecret, peakRoundId?: bigint): Promise<ExecuteResult> {
    if (this.#done.has(order.id)) return { status: "skipped", why: "done" };
    if (this.pausedUntil !== undefined) return { status: "skipped", why: "paused" };
    const failure = this.#failures.get(order.id);
    if (failure && this.#o.now() < failure.retryAt) return { status: "skipped", why: "backoff" };

    const params = { kind: leg.params.kind, triggerPrice: leg.params.triggerPrice, slippageBps: leg.params.slippageBps, trailBps: leg.params.trailBps };
    const trailing = leg.params.kind === KIND_TRAILING_STOP;
    if (trailing && peakRoundId === undefined) return this.#retrySoon(order.id, "no peak round");
    const call = trailing
      ? ({ functionName: "executeTrailing", args: [order.id, params, leg.salt, peakRoundId!] } as const)
      : ({ functionName: "execute", args: [order.id, params, leg.salt] } as const);
    const simulate = () =>
      this.#o.client.simulateContract({ account: this.#o.from, address: this.#o.escrow, abi: veilstopEscrowAbi, ...call } as Parameters<ExecutorOptions["client"]["simulateContract"]>[0]);
    try {
      await simulate();
    } catch (error) {
      return this.#retrySoon(order.id, `simulation: ${errorName(error)}`);
    }
    // A passing simulation clears the failure count, unless a signature or send was spent in vain
    // within the last hour. Otherwise an order whose transaction keeps failing after a passing
    // simulation would cost a signature every 15 seconds.
    const last = this.#failures.get(order.id);
    if (last && (last.spentAt === undefined || this.#o.now() - last.spentAt >= HOUR_MS)) this.#failures.delete(order.id);

    const data = encodeFunctionData({ abi: veilstopEscrowAbi, ...call } as Parameters<typeof encodeFunctionData<typeof veilstopEscrowAbi>>[0]);
    let request: TxRequest;
    try {
      const estimate = await this.#o.client.estimateGas({ account: this.#o.from, to: this.#o.escrow, data });
      this.#nonce ??= await this.#o.client.getTransactionCount({ address: this.#o.from, blockTag: "pending" });
      request = { to: this.#o.escrow, data, nonce: this.#nonce, gas: (estimate * 13n) / 10n };
    } catch (error) {
      return this.#retrySoon(order.id, `estimate: ${errorName(error)}`);
    }

    let signed: Hex;
    try {
      signed = await this.#o.sign(request);
    } catch (error) {
      // Nothing was broadcast, so the local nonce stays valid.
      return this.#signFailed(order.id, error);
    }
    this.#signedAt.push(this.#o.now());
    while (this.#o.now() - this.#signedAt[0] >= HOUR_MS) this.#signedAt.shift();

    // The signature took seconds. If the feed or the pool moved meanwhile, the transaction would revert
    // onchain with the whole leg in its calldata, so it is dropped unsent and its nonce is used again.
    try {
      await simulate();
    } catch (error) {
      return this.#fail(order.id, `resimulation: ${errorName(error)}`);
    }

    let hash: Hex;
    try {
      hash = await this.#o.broadcast(signed);
      this.#nonce++;
    } catch (error) {
      this.#nonce = undefined;
      return this.#fail(order.id, `send: ${errorName(error)}`);
    }

    try {
      const receipt = await this.#o.client.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") return this.#fail(order.id, "reverted onchain", hash);
    } catch (error) {
      // Unknown outcome. Back off, the next sync shows whether the order closed. The tx may have been
      // dropped, so the next send asks the chain for the pending nonce instead of counting on.
      this.#nonce = undefined;
      return this.#fail(order.id, `receipt: ${errorName(error)}`, hash);
    }
    this.#done.add(order.id);
    this.#failures.delete(order.id);
    this.stats.executed++;
    return { status: "executed", hash };
  }

  /** A sign error. A used up budget and a lost registration pause every send and are not order failures. */
  async #signFailed(id: bigint, error: unknown): Promise<ExecuteResult> {
    const text = errorText(error);
    const now = this.#o.now();
    if (BUDGET_USED_UP.test(text)) {
      let resetAt: number | undefined;
      try {
        resetAt = await this.#o.budgetResetAt?.();
      } catch {
        resetAt = undefined;
      }
      // Without the view, the window rule gives an estimate: a window lasts an hour from its first
      // signature, which is no later than the oldest signature this process got within the last hour.
      while (this.#signedAt.length > 0 && now - this.#signedAt[0] >= HOUR_MS) this.#signedAt.shift();
      resetAt ??= (this.#signedAt[0] ?? now) + HOUR_MS;
      this.#pausedUntil = Math.max(resetAt, now + MIN_PAUSE_MS);
      return { status: "paused", why: "signature budget used up", until: this.#pausedUntil };
    }
    if (AGENT_INVALID.test(text)) {
      this.#o.onAgentInvalid?.();
      this.#pausedUntil = now + REGISTRATION_PAUSE_MS;
      return { status: "paused", why: "agent not registered", until: this.#pausedUntil };
    }
    return this.#fail(id, `send: ${errorName(error)}`);
  }

  /** A failure that cost no signature: a flat short wait, and the failure count stays as it is. */
  #retrySoon(id: bigint, why: string): ExecuteResult {
    const previous = this.#failures.get(id);
    this.#failures.set(id, { ...previous, count: previous?.count ?? 0, retryAt: this.#o.now() + this.#o.simulationRetryMs });
    this.stats.failed++;
    return { status: "failed", why };
  }

  /** A failure that spent a signature or a send: exponential backoff. */
  #fail(id: bigint, why: string, hash?: Hex): ExecuteResult {
    const count = (this.#failures.get(id)?.count ?? 0) + 1;
    const wait = Math.min(this.#o.backoffMs * 2 ** (count - 1), this.#o.maxBackoffMs);
    const now = this.#o.now();
    this.#failures.set(id, { count, retryAt: now + wait, spentAt: now });
    this.stats.failed++;
    return hash ? { status: "failed", why, hash } : { status: "failed", why };
  }
}
