import { deriveOrderKeyPair, exportPublicKey, importPublicKey, randomSalt, sealOrder, type EnvelopeRow, type OrderParams, type OrderStore } from "@veilstop/shared";
import { getAddress, zeroHash, type Address, type Hex } from "viem";

import type { MarketView } from "../src/decide.ts";
import type { TxRequest } from "../src/executor.ts";
import type { Round } from "../src/feed-history.ts";
import type { EscrowOrder, EscrowReader } from "../src/orderbook.ts";

export const CHAIN_ID = 46630;
export const ESCROW: Address = getAddress("0x71d4dafe4ca8fcbcb0374dd6e6e459e6411509dc");
export const TOKEN: Address = "0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E";
export const OWNER: Address = "0x1111111111111111111111111111111111111111";

export async function agentKey() {
  const pair = await deriveOrderKeyPair(new Uint8Array(32).fill(9));
  return { pair, publicKey: await importPublicKey(await exportPublicKey(pair.publicKey)) };
}

/** A key ring lookup that knows only version 1, the shape OrderBook takes (audit F-08). */
export function v1Key(key: CryptoKey): (version: number) => CryptoKey | undefined {
  return (version) => (version === 1 ? key : undefined);
}

/** A second order key, the one a rotation to version 2 would derive. */
export async function agentKeyV2() {
  const pair = await deriveOrderKeyPair(new Uint8Array(32).fill(10));
  return { pair, publicKey: await importPublicKey(await exportPublicKey(pair.publicKey)) };
}

export class MemoryStore implements OrderStore {
  rows: EnvelopeRow[] = [];
  reads = 0;
  async put(row: EnvelopeRow) {
    this.rows.push(row);
  }
  async byCommitments(chainId: number, escrow: Address, commitments: readonly Hex[]) {
    this.reads++;
    return this.rows.filter((r) => r.chainId === chainId && r.escrow === escrow && commitments.includes(r.commitment.toLowerCase() as Hex));
  }
  batchReads = 0;
  async byCommitmentsBatch(chainId: number, escrow: Address, commitments: readonly Hex[]) {
    this.batchReads++;
    return this.byCommitments(chainId, escrow, commitments);
  }
}

/**
 * Splits a one step fake send into the executor's sign and broadcast steps. The fake runs at broadcast,
 * so a transaction that is signed but never broadcast never reaches it.
 */
export function fakeSigner(send: (tx: TxRequest) => Hex | Promise<Hex>) {
  const signed = new Map<Hex, TxRequest>();
  return {
    sign: async (tx: TxRequest) => {
      const raw = `0x${(signed.size + 1).toString(16).padStart(8, "0")}` as Hex;
      signed.set(raw, tx);
      return raw;
    },
    broadcast: async (raw: Hex) => send(signed.get(raw)!),
  };
}

export const FEED: Address = "0xca85975c8bcaab1d4d76263efc1bbdb03c6c1e46";

/** The fields escrow v6 stores per order at creation: the market's slippage limit, its feed and that feed's round. */
export const ANCHOR = { maxSlippageBps: 500, startFeed: FEED, startRound: 1n };

export class FakeReader implements EscrowReader {
  orders: EscrowOrder[] = [];
  market: MarketView = { enabled: true, feedOk: true, fresh: true, oraclePaused: false, withinBand: true, feedPrice: 390_00000000n };
  /** Feed rounds, round IDs 1, 2, 3 and so on. The last one is the latest. */
  feedRounds: Round[] = [{ roundId: 1n, answer: 390_00000000n, updatedAt: 100n }];
  roundReads = 0;
  /** Block time the next placed order gets. */
  now = 1_000n;
  /** Appends a round and makes it the market price. */
  push(answer: bigint, updatedAt: bigint) {
    this.feedRounds.push({ roundId: BigInt(this.feedRounds.length + 1), answer, updatedAt });
    this.market = { ...this.market, feedPrice: answer };
  }
  async marketFeed() {
    return FEED;
  }
  async latestRound() {
    return { ...this.feedRounds[this.feedRounds.length - 1] };
  }
  async rounds(_feed: Address, ids: readonly bigint[]) {
    this.roundReads += ids.length;
    return ids.map((id) => {
      const r = this.feedRounds[Number(id) - 1];
      return r ? { ...r } : undefined;
    });
  }
  async nextOrderId() {
    return BigInt(this.orders.length + 1);
  }
  async getOrders(ids: readonly bigint[]) {
    return ids.map((id) => ({ ...this.orders[Number(id) - 1] }));
  }
  async marketStatus() {
    return { ...this.market };
  }
  /** 18 decimal Stock Token, 8 decimal feed, 6 decimal USDG, like the escrow's priceScale. */
  priceScale = 10n ** 20n;
  async marketPriceScale() {
    return this.priceScale;
  }
}

/** One USD in USDG base units (6 decimals). */
export const USD = 1_000_000n;

/** Seals the legs like the browser does and registers an open order on the fake chain. */
export async function placeOrder(reader: FakeReader, store: MemoryStore, legs: OrderParams[], opts: { amount?: bigint; expiry?: bigint; createdAt?: bigint; buy?: boolean; maxSlippageBps?: number; sealTo?: CryptoKey; keyVersion?: number } = {}) {
  const publicKey = opts.sealTo ?? (await agentKey()).publicKey;
  const amount = opts.amount ?? 10n ** 17n;
  const expiry = opts.expiry ?? 2_000_000_000n;
  const ctx = { chainId: CHAIN_ID, escrow: ESCROW, owner: OWNER, token: TOKEN, amount, expiry };
  const commitments: Hex[] = [];
  const salts: Hex[] = [];
  for (const params of legs) {
    const salt = randomSalt();
    const { commitment, envelope } = await sealOrder(publicKey, ctx, params, salt, opts.keyVersion);
    await store.put({ chainId: CHAIN_ID, escrow: ESCROW, owner: OWNER, commitment, envelope });
    commitments.push(commitment);
    salts.push(salt);
  }
  const createdAt = opts.createdAt ?? reader.now;
  // Like the escrow: the feed's latest round when the order lands.
  const startRound = reader.feedRounds.filter((r) => r.updatedAt <= createdAt).at(-1)?.roundId ?? 1n;
  reader.orders.push({
    owner: OWNER,
    expiry,
    status: 1,
    buy: opts.buy ?? false,
    token: TOKEN,
    createdAt,
    maxSlippageBps: opts.maxSlippageBps ?? 500,
    startFeed: FEED,
    startRound,
    amount,
    commitmentA: commitments[0],
    commitmentB: commitments[1] ?? zeroHash,
  });
  return { id: BigInt(reader.orders.length), commitments, salts };
}
