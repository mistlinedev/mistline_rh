// Writes test/fixtures/commitment-vectors.json. The Foundry test VeilstopCommitmentVectors reads the
// same file and checks that VeilstopEscrow.computeCommitment returns the same hashes.
import { writeFileSync } from "node:fs";
import { COMMITMENT_TAG, computeCommitment, type CommitmentContext, type OrderParams } from "../src/order.ts";

const cases: { ctx: CommitmentContext; params: OrderParams; salt: `0x${string}` }[] = [
  {
    ctx: {
      chainId: 46630,
      escrow: "0x00000000000000000000000000000000000e5c40",
      owner: "0x1111111111111111111111111111111111111111",
      token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
      amount: 10n ** 18n,
      expiry: 1_800_000_000n,
    },
    params: { kind: 0, triggerPrice: 380_00000000n, slippageBps: 100, trailBps: 0 },
    salt: "0x0101010101010101010101010101010101010101010101010101010101010101",
  },
  {
    ctx: {
      chainId: 4663,
      escrow: "0x00000000000000000000000000000000000e5c40",
      owner: "0x2222222222222222222222222222222222222222",
      token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
      amount: 123_456_789_000_000_000_000n,
      expiry: 2n ** 64n - 1n,
    },
    params: { kind: 1, triggerPrice: 2n ** 200n, slippageBps: 9999, trailBps: 0 },
    salt: "0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe",
  },
  {
    ctx: {
      chainId: 46630,
      escrow: "0x0000000000000000000000000000000000ba5ed0",
      owner: "0x3333333333333333333333333333333333333333",
      token: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9",
      amount: 1n,
      expiry: 1n,
    },
    params: { kind: 0, triggerPrice: 1n, slippageBps: 0, trailBps: 0 },
    salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  {
    ctx: {
      chainId: 4663,
      escrow: "0x0000000000000000000000000000000000ba5ed0",
      owner: "0x4444444444444444444444444444444444444444",
      token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
      amount: 25n * 10n ** 17n,
      expiry: 1_900_000_000n,
    },
    params: { kind: 2, triggerPrice: 0n, slippageBps: 150, trailBps: 750 },
    salt: "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a",
  },
  // Buy orders: the token is still the Stock Token, the amount is the escrowed USDG (6 decimals).
  {
    ctx: {
      chainId: 46630,
      escrow: "0x00000000000000000000000000000000000e5c40",
      owner: "0x5555555555555555555555555555555555555555",
      token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
      amount: 20_000_000n,
      expiry: 1_800_000_000n,
    },
    params: { kind: 3, triggerPrice: 384_00000000n, slippageBps: 100, trailBps: 0 },
    salt: "0x3333333333333333333333333333333333333333333333333333333333333333",
  },
  {
    ctx: {
      chainId: 4663,
      escrow: "0x0000000000000000000000000000000000ba5ed0",
      owner: "0x6666666666666666666666666666666666666666",
      token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
      amount: 2n ** 128n - 1n,
      expiry: 2n ** 64n - 1n,
    },
    params: { kind: 4, triggerPrice: 2n ** 200n, slippageBps: 9999, trailBps: 0 },
    salt: "0x4444444444444444444444444444444444444444444444444444444444444444",
  },
];

const vectors = cases.map(({ ctx, params, salt }) => ({
  chainId: ctx.chainId.toString(),
  escrow: ctx.escrow,
  owner: ctx.owner,
  token: ctx.token,
  amount: ctx.amount.toString(),
  expiry: ctx.expiry.toString(),
  kind: params.kind.toString(),
  triggerPrice: params.triggerPrice.toString(),
  slippageBps: params.slippageBps.toString(),
  trailBps: params.trailBps.toString(),
  salt,
  commitment: computeCommitment(ctx, params, salt),
}));

const out = new URL("../test/fixtures/commitment-vectors.json", import.meta.url);
writeFileSync(out, JSON.stringify({ tag: COMMITMENT_TAG, vectors }, null, 2) + "\n");
console.log(`wrote ${vectors.length} vectors`);
