// Creating an order from the browser, in the same order as ops/scripts/create-order.ts:
// fetch the agent's order key from NEAR, seal each leg here, keep the trigger and salt in this
// browser, upload the ciphertext, then escrow the tokens (USDG for a buy order) behind the
// commitments. The trigger never leaves this tab in the clear.
import { erc20Abi, parseEventLogs, type Address, type Hex, type WalletClient } from "viem";
import { HttpEnvelopeUploader, importPublicKey, randomSalt, sealOrder, veilstopEscrowAbi, type OrderParams } from "@veilstop/shared";

import { chain, publicClient } from "./chain.ts";
import { deployment, type WebMarket } from "./deployment.ts";
import { readAllowance, readPreflight } from "./escrow.ts";
import { getOrderKeyVersion, getOrderPublicKey } from "./near.ts";
import { preflightProblem } from "./preflight.ts";
import { saveSecrets } from "./secrets.ts";

export type CreateStep = "check" | "key" | "seal" | "upload" | "approve" | "create" | "done";

export const STEP_LABELS: Record<CreateStep, string> = {
  check: "Checking the escrow's limits",
  key: "Fetching the agent's order key from NEAR",
  seal: "Encrypting the trigger in this browser",
  upload: "Uploading the ciphertext",
  approve: "Approve the exact amount in your wallet",
  create: "Confirm the order in your wallet",
  done: "Order created",
};

export interface CreateRequest {
  wallet: WalletClient;
  owner: Address;
  market: WebMarket;
  /** True for a buy order: `amount` is USDG and the escrow buys the market's token with it. */
  buy: boolean;
  amount: bigint;
  legs: OrderParams[];
  expiryDays: number;
  onStep: (step: CreateStep) => void;
}

export interface CreateResult {
  orderId: bigint;
  hash: Hex;
}

/**
 * Uploads go through the site's /api/envelopes Function (audit F-12), which checks the row and limits
 * uploads per network and per owner. The bundle carries no Supabase key.
 */
export const ENVELOPE_ENDPOINT = "/api/envelopes";
function store(): HttpEnvelopeUploader {
  return new HttpEnvelopeUploader({ endpoint: ENVELOPE_ENDPOINT });
}

async function confirm(hash: Hex): Promise<void> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`The transaction reverted: ${hash}`);
}

export async function createOrder(req: CreateRequest): Promise<CreateResult> {
  const { wallet, owner, market, amount, legs, buy } = req;
  if (legs.length !== 1 && legs.length !== 2) throw new Error("An order has one or two legs");
  if (buy && legs.length !== 1) throw new Error("A buy order has one leg");
  const asset = buy ? deployment.usdg : market.token;

  // Fresh reads before anything is sealed, uploaded or approved: an order the escrow would refuse
  // (paused, market off, over a cap) stops here instead of after the approve.
  req.onStep("check");
  const slippageBps = Math.max(...legs.map((leg) => leg.slippageBps));
  const problem = preflightProblem(await readPreflight(market.token), buy, amount, slippageBps);
  if (problem) throw new Error(problem);

  req.onStep("key");
  const [orderKey, keyVersion] = await Promise.all([getOrderPublicKey(), getOrderKeyVersion()]);
  if (!orderKey) throw new Error("The agent has not published an order key yet, so orders cannot be encrypted");
  const recipient = await importPublicKey(orderKey as Hex);

  req.onStep("seal");
  const block = await publicClient.getBlock();
  const expiry = block.timestamp + BigInt(req.expiryDays) * 86_400n;
  const ctx = { chainId: deployment.chainId, escrow: deployment.escrow, owner, token: market.token, amount, expiry };
  const sealed = [];
  for (const params of legs) {
    const salt = randomSalt();
    const { commitment, envelope } = await sealOrder(recipient, ctx, params, salt, keyVersion);
    sealed.push({ params, salt, commitment, envelope });
  }
  // Saved before anything leaves the tab, so a failed upload or a closed wallet popup never
  // leaves an order whose trigger the owner cannot see.
  saveSecrets(
    owner,
    sealed.map((s) => ({
      commitment: s.commitment,
      kind: s.params.kind,
      triggerPrice: s.params.triggerPrice.toString(),
      slippageBps: s.params.slippageBps,
      trailBps: s.params.trailBps,
      salt: s.salt,
      savedAt: Date.now(),
    })),
  );

  req.onStep("upload");
  const orders = store();
  for (const s of sealed) {
    await orders.put({ chainId: deployment.chainId, escrow: deployment.escrow, owner, commitment: s.commitment, envelope: s.envelope });
  }

  if ((await readAllowance(owner, asset)) < amount) {
    req.onStep("approve");
    const hash = await wallet.writeContract({
      account: owner,
      chain,
      address: asset,
      abi: erc20Abi,
      functionName: "approve",
      args: [deployment.escrow, amount],
    });
    await confirm(hash);
  }

  req.onStep("create");
  const { request } = buy
    ? await publicClient.simulateContract({
        account: owner,
        address: deployment.escrow,
        abi: veilstopEscrowAbi,
        functionName: "createBuyOrder",
        args: [market.token, amount, sealed[0].commitment, expiry],
      })
    : sealed.length === 1
      ? await publicClient.simulateContract({
          account: owner,
          address: deployment.escrow,
          abi: veilstopEscrowAbi,
          functionName: "createOrder",
          args: [market.token, amount, sealed[0].commitment, expiry],
        })
      : await publicClient.simulateContract({
          account: owner,
          address: deployment.escrow,
          abi: veilstopEscrowAbi,
          functionName: "createBracket",
          args: [market.token, amount, sealed[0].commitment, sealed[1].commitment, expiry],
        });
  const hash = await wallet.writeContract({ ...(request as Parameters<WalletClient["writeContract"]>[0]), chain });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success") throw new Error(`The order transaction reverted: ${hash}`);
  const [created] = parseEventLogs({ abi: veilstopEscrowAbi, eventName: "OrderCreated", logs: receipt.logs });
  req.onStep("done");
  return { orderId: created.args.orderId, hash };
}

export async function cancelOrder(wallet: WalletClient, owner: Address, orderId: bigint): Promise<Hex> {
  const { request } = await publicClient.simulateContract({
    account: owner,
    address: deployment.escrow,
    abi: veilstopEscrowAbi,
    functionName: "cancelOrder",
    args: [orderId],
  });
  const hash = await wallet.writeContract({ ...(request as Parameters<WalletClient["writeContract"]>[0]), chain });
  await confirm(hash);
  return hash;
}
