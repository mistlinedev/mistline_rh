"use client";

import Link from "next/link";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useSwitchChain, useWalletClient } from "wagmi";
import { type OrderParams } from "@veilstop/shared";
import type { Address } from "viem";

import { chain } from "@/lib/chain";
import { cancelOrder, createOrder, STEP_LABELS, type CreateStep } from "@/lib/create";
import { deployment, explorerTx, network } from "@/lib/deployment";
import { explain } from "@/lib/errors";
import { readBalances, readMarket, readOrders, readOrderSlippageLimits, readOwnerChanges, readPoolBook, type MarketState, type OrderRecord } from "@/lib/escrow";
import { changeIsLive } from "@/lib/owner-changes";
import { exportSecrets, loadSecrets, type LegSecret } from "@/lib/secrets";
import { lifeHoursFor, ticketDistance } from "@/lib/shakeout";
import { agentLabel, watching } from "@/lib/liveness";
import { openSlippageProblem, orderStatus, STATUS_OPEN } from "@/lib/status";
import { useAgentLiveness } from "@/lib/use-agent";
import { checkTicket, describeMinOut, isBuyTicket, kindLabel, legText, legTriggerNow, type TicketCheck, type TicketInput, type TicketKind } from "@/lib/ticket";
import { formatAge, formatBps, formatPrice, formatUnits, formatUtc, percentText, shortHex } from "@/lib/units";
import { useMedia } from "@/lib/use-media";

import { CopilotPanel } from "./copilot-panel";
import { MarketContext, symbolFor, useSelectedMarket } from "./market-context";
import { EarningsNote } from "./earnings-note";
import { ShakeoutCheck } from "./shakeout-check";
import { Dot, ErrorLine, ExtLink, Pill, SectionTitle, Skeleton } from "./ui";

// v2 since the box also accepts the Terms, so an earlier tick does not count for them.
const DISCLAIMER_KEY = "veilstop:disclaimer:v2";
const POLL = 30_000;
const EMPTY: TicketInput = { kind: "stop", amount: "", stop: "", takeProfit: "", trail: "", entry: "", slippageBps: 100 };

export function OrderApp() {
  const [symbolPick, setSymbolPick] = useState(deployment.markets[0].symbol);
  const market = deployment.markets.find((m) => m.symbol === symbolPick) ?? deployment.markets[0];
  const { address } = useAccount();
  const marketQ = useQuery({ queryKey: ["market", market.token], queryFn: () => readMarket(market), refetchInterval: POLL });
  const balancesQ = useQuery({ queryKey: ["balances", address], queryFn: () => readBalances(address as Address), enabled: !!address, refetchInterval: POLL });
  const ordersQ = useQuery({ queryKey: ["orders"], queryFn: readOrders, refetchInterval: POLL });
  const tokenBalance = address ? balancesQ.data?.tokens[market.symbol] : undefined;
  const usdgBalance = address ? balancesQ.data?.usdg : undefined;
  // From 1024 px the guide (shakeout check and the steps) sits in the left column next to a short
  // ticket. Below that the ticket carries both, folded.
  const wide = useMedia("(min-width: 1024px)");

  const [input, setInput] = useState<TicketInput>(EMPTY);
  const [expiryDays, setExpiryDays] = useState(7);
  const [presetN, setPresetN] = useState(0);
  // The pool's ticks for the depth warning, read only once an amount is typed.
  const poolQ = useQuery({ queryKey: ["pool", market.pool], queryFn: () => readPoolBook(market), enabled: input.amount.trim() !== "", refetchInterval: POLL });
  const state = marketQ.data;
  const facts = state
    ? {
        feedPrice: state.fresh && state.feedOk ? state.feedPrice : undefined,
        lastFeedPrice: state.feedOk ? state.feedPrice : undefined,
        maxSlippageBps: state.maxSlippageBps,
        priceScale: state.priceScale,
        tokenDecimals: state.tokenDecimals,
        usdgDecimals: state.usdgDecimals,
        balance: tokenBalance,
        usdgBalance,
        caps: state.caps,
        pool: poolQ.data ? { book: poolQ.data, stockIsToken0: market.stockIsToken0 } : undefined,
        symbol: market.symbol,
      }
    : undefined;
  const check = useMemo(
    () => (facts ? checkTicket(input, facts) : undefined),
    [input, facts?.feedPrice, facts?.lastFeedPrice, facts?.balance, facts?.usdgBalance, facts?.maxSlippageBps, facts?.caps?.openSell, facts?.caps?.openBuy, facts?.caps?.sell.maxOrder, facts?.caps?.buy.maxOrder, facts?.caps?.sell.minOrder, facts?.caps?.buy.minOrder, poolQ.data],
  );
  const ticket: TicketState = { input, setInput, expiryDays, setExpiryDays, check };

  return (
    <MarketContext.Provider value={market}>
    <div className="pt-8">
      <MarketStrip
        state={state}
        error={marketQ.error}
        onPick={(sym) => {
          if (sym === market.symbol) return;
          // The amount and the levels belong to the old market, so the ticket starts empty.
          setSymbolPick(sym);
          setInput(EMPTY);
        }}
      />
      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] lg:items-start">
        <div className="order-2 min-w-0 space-y-8 lg:order-1">
          {wide && <Guide ticket={ticket} market={state} />}
          <OrdersPanel owner={address} orders={ordersQ.data} market={state} loading={ordersQ.isPending} error={ordersQ.error} />
        </div>
        <div className="ticket-dock order-1 min-w-0 lg:order-2">
          <Ticket ticket={ticket} market={state} balance={tokenBalance} usdgBalance={usdgBalance} eth={balancesQ.data?.eth} folded={!wide} presetN={presetN} />
        </div>
      </div>
      <CopilotDock
        market={state}
        balance={tokenBalance}
        usdgBalance={usdgBalance}
        onUse={(draft, days) => {
          setInput(draft);
          if (EXPIRY.includes(days)) setExpiryDays(days);
          setPresetN((n) => n + 1);
        }}
      />
    </div>
    </MarketContext.Provider>
  );
}

/** The ticket's input lives in OrderApp, so the guide in the left column reads the same order. */
interface TicketState {
  input: TicketInput;
  setInput: (input: TicketInput) => void;
  expiryDays: number;
  setExpiryDays: (days: number) => void;
  check?: TicketCheck;
}

/**
 * One agent read shared by the market strip and the order list (same query keys, one request each):
 * the NEAR registry plus the agent's own last tick, so a dead CVM with a valid attestation no longer
 * reads as online (audit F-05).
 */
function useAgents() {
  const { liveness } = useAgentLiveness();
  return { liveness, agentUp: watching(liveness) };
}

function MarketStrip({ state, error, onPick }: { state?: MarketState; error: Error | null; onPick: (symbol: string) => void }) {
  const selected = useSelectedMarket();
  const age = state ? Number(state.chainNow - state.feedUpdatedAt) : 0;
  const live = state && state.enabled && state.feedOk && state.fresh && !state.oraclePaused;
  const { liveness } = useAgents();
  const agentPill = agentLabel(liveness);
  // Same query key as the verify page. A queued owner change only protects users who see it.
  const changes = useQuery({ queryKey: ["escrow", "ownerChanges"], queryFn: readOwnerChanges, refetchInterval: 60_000 });
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const queued: Array<{ what: string; readyAt: bigint }> = [];
  if (changes.data) {
    const { agent, markets, gracePeriod } = changes.data;
    if (agent && changeIsLive(agent.readyAt, nowSec, gracePeriod)) queued.push({ what: "a new agent address", readyAt: agent.readyAt });
    for (const m of markets) {
      if (m.token.toLowerCase() === selected.token.toLowerCase() && changeIsLive(m.readyAt, nowSec, gracePeriod)) queued.push({ what: `a change to the ${m.symbol} market`, readyAt: m.readyAt });
    }
  }
  return (
    <section data-ch="Market" className="card flex flex-wrap items-center gap-x-8 gap-y-4 px-5 py-4">
      <div>
        {deployment.markets.length > 1 ? (
          <div role="radiogroup" aria-label="Market" className="mb-1 flex flex-wrap gap-1">
            {deployment.markets.map((m) => (
              <button
                key={m.symbol}
                type="button"
                role="radio"
                aria-checked={m.symbol === selected.symbol}
                onClick={() => onPick(m.symbol)}
                className={`rounded-md border px-2 py-0.5 text-xs ${m.symbol === selected.symbol ? "border-amber text-ink" : "border-line text-muted hover:text-ink"}`}
              >
                {m.symbol}
              </button>
            ))}
          </div>
        ) : null}
        <div className="text-xs text-muted">{selected.symbol} Stock Token</div>
        <div className="num mt-0.5 text-2xl">{state ? `$${formatPrice(state.feedPrice)}` : <Skeleton className="h-7 w-28" />}</div>
      </div>
      <div className="text-sm">
        <div className="text-xs text-muted">Chainlink feed</div>
        {state ? (
          <div className="mt-1 flex items-center gap-2">
            <Pill tone={live ? "live" : "wait"}>
              <Dot tone={live ? "live" : "wait"} />
              {live ? "Fresh" : "Not fresh, orders wait"}
            </Pill>
            <span className="text-muted">updated {formatAge(age)}</span>
          </div>
        ) : (
          <Skeleton className="mt-1 h-5 w-48" />
        )}
      </div>
      <div className="text-sm">
        <div className="text-xs text-muted">Pool price</div>
        {state ? (
          <div className="mt-1">
            <span className="num">${formatPrice(state.poolPrice)}</span>
            <span className={`ml-2 ${state.withinBand ? "text-muted" : "text-warn"}`}>
              {formatBps(Number(state.deviationBps))} from the feed, limit {formatBps(state.maxDeviationBps)}
            </span>
          </div>
        ) : (
          <Skeleton className="mt-1 h-5 w-40" />
        )}
      </div>
      <div className="text-sm">
        <div className="text-xs text-muted">Agent</div>
        {liveness.state !== "checking" ? (
          <div className="mt-1">
            <Link href="/verify/" className="hover:opacity-80" title={liveness.reason}>
              <Pill tone={agentPill.tone} wrap>
                <Dot tone={agentPill.tone} />
                {agentPill.text}
              </Pill>
            </Link>
          </div>
        ) : (
          <Skeleton className="mt-1 h-5 w-40" />
        )}
      </div>
      {queued.map((q) => (
        <Link key={q.what} href="/verify/" className="basis-full text-sm hover:opacity-80">
          <Pill tone="warn" wrap>
            The owner queued {q.what}. It can apply from {formatUtc(q.readyAt)}, so you can cancel your orders first. Details on Verify.
          </Pill>
        </Link>
      ))}
      {error && <ErrorLine>Market read failed, retrying: {error.message.split("\n")[0]}</ErrorLine>}
    </section>
  );
}

const SELL_KINDS: { id: TicketKind; label: string; hint: string }[] = [
  { id: "stop", label: "Stop-loss", hint: "Sell if the price falls to your stop" },
  { id: "tp", label: "Take-profit", hint: "Sell if the price rises to your target" },
  { id: "trail", label: "Trailing", hint: "Sell if the price falls a set percent from its highest point after you place the order" },
  { id: "bracket", label: "Bracket", hint: "Stop and target on the same tokens, the first to trigger wins" },
];
const BUY_KINDS: { id: TicketKind; label: string; hint: string }[] = [
  { id: "dip", label: "Buy the dip", hint: "Buy if the price falls to your level. Nobody sees the level until it fills" },
  { id: "breakout", label: "Breakout", hint: "Buy if the price rises to your level, for example above a recent high" },
];
const SLIPPAGE = [50, 100, 200];
const EXPIRY = [1, 7, 30, 90];

/**
 * Refetch the order list until `done` holds or about ten seconds pass. The RPC can answer a log
 * read from a node that has not seen the receipt's block yet, so one refetch is not enough.
 */
async function refreshOrders(queryClient: QueryClient, done: (orders: OrderRecord[]) => boolean) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await queryClient.invalidateQueries({ queryKey: ["orders"] });
    const orders = queryClient.getQueryData<OrderRecord[]>(["orders"]);
    if (orders && done(orders)) return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

function Ticket(props: { ticket: TicketState; market?: MarketState; balance?: bigint; usdgBalance?: bigint; eth?: bigint; folded: boolean; presetN: number }) {
  const { ticket, market, balance, usdgBalance, eth, folded } = props;
  const { input, check, expiryDays } = ticket;
  const { address, chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const { switchChain } = useSwitchChain();
  const queryClient = useQueryClient();
  const [accepted, setAccepted] = useState(false);
  const [step, setStep] = useState<CreateStep | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: bigint; hash: string } | null>(null);
  const [flash, setFlash] = useState(false);
  useEffect(() => setAccepted(localStorage.getItem(DISCLAIMER_KEY) === "yes"), []);
  const ticketRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!props.presetN) return;
    setFailure(null);
    setCreated(null);
    ticketRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 1600);
    return () => clearTimeout(t);
  }, [props.presetN]);

  const buy = isBuyTicket(input.kind);
  const symbol = useSelectedMarket().symbol;
  const touched = input.amount !== "" || input.stop !== "" || input.takeProfit !== "" || input.trail !== "" || input.entry !== "";
  const set = (patch: Partial<TicketInput>) => (ticket.setInput({ ...input, ...patch }), setFailure(null), setCreated(null));
  const setSide = (toBuy: boolean) => {
    if (toBuy === buy) return;
    // The amount changes unit (TSLA or USDG), so it starts empty on the other side.
    set({ kind: toBuy ? "dip" : "stop", amount: "", stop: "", takeProfit: "", trail: "", entry: "" });
  };

  const priceAt = (pct: number) => (market ? ((Number(market.feedPrice) / 1e8) * (1 + pct / 100)).toFixed(2) : "");
  const held = buy ? usdgBalance : balance;
  const heldDecimals = buy ? (market?.usdgDecimals ?? 6) : (market?.tokenDecimals ?? 18);
  // The order's size in dollars for the earnings note: tokens at the feed price, or the USDG to spend.
  const typed = Number(input.amount);
  const orderUsd = !Number.isFinite(typed) || typed <= 0 ? undefined : buy ? typed : market ? typed * (Number(market.feedPrice) / 1e8) : undefined;
  const amountAt = (share: number) => (held === undefined ? "" : formatUnits((held * BigInt(share)) / 100n, heldDecimals, buy ? 2 : 6).replace(/,/g, ""));

  const busy = step !== null && step !== "done";
  const wrongChain = !!address && chainId !== chain.id;
  const ready = !!address && !wrongChain && !!wallet && !!check && check.errors.length === 0 && check.legs.length > 0 && accepted && !busy;

  async function submit() {
    if (!ready || !market || !check?.amount || !address || !wallet) return;
    setFailure(null);
    setCreated(null);
    try {
      const result = await createOrder({ wallet, owner: address, market: market.market, buy, amount: check.amount, legs: check.legs, expiryDays, onStep: setStep });
      setCreated({ id: result.orderId, hash: result.hash });
      ticket.setInput({ ...input, amount: "", stop: "", takeProfit: "", trail: "", entry: "" });
      await Promise.all([refreshOrders(queryClient, (orders) => orders.some((o) => o.id === result.orderId)), queryClient.invalidateQueries({ queryKey: ["balances"] })]);
    } catch (error) {
      setFailure(explain(error));
    } finally {
      setStep(null);
    }
  }

  const kinds = buy ? BUY_KINDS : SELL_KINDS;
  const priceUsd = market ? Number(market.feedPrice) / 1e8 : undefined;
  const distance = ticketDistance(input.kind, input.stop, input.trail, priceUsd);
  return (
    <section ref={ticketRef} className={`card scroll-mt-20 p-5 transition-shadow duration-700 ${flash ? "ring-2 ring-amber/60" : ""}`}>
      <h1 className="font-display text-[1.65rem] leading-tight tracking-tight">New private order</h1>
      <p className="mt-1 text-sm text-muted">The price is encrypted in this browser and stays hidden until the order fills.</p>

      <div role="radiogroup" aria-label="Side" className="mt-4 grid grid-cols-2 gap-1 rounded-xl border border-line bg-bg p-1 text-sm">
        {[false, true].map((b) => (
          <button
            key={String(b)}
            role="radio"
            aria-checked={buy === b}
            onClick={() => setSide(b)}
            className={`rounded-lg py-1.5 font-medium ${buy === b ? "bg-raised text-ink shadow-sm" : "text-muted hover:text-ink"}`}
          >
            {b ? `Buy ${symbol}` : `Sell ${symbol}`}
          </button>
        ))}
      </div>

      <div role="tablist" className={`mt-2 grid gap-1 text-xs sm:text-sm ${buy ? "grid-cols-2" : "grid-cols-4"}`}>
        {kinds.map((k) => (
          <button
            key={k.id}
            role="tab"
            aria-selected={input.kind === k.id}
            onClick={() => set({ kind: k.id })}
            className={`rounded-lg border px-1 py-1.5 sm:px-2 ${input.kind === k.id ? "border-line-strong text-ink" : "border-transparent text-muted hover:text-ink"}`}
          >
            {k.label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted">{kinds.find((k) => k.id === input.kind)?.hint}</p>

      <label className="mt-4 block text-sm">
        <span className="flex justify-between text-muted">
          <span>{buy ? "Spend" : "Amount"}</span>
          <span className="num text-xs">{held === undefined ? (address ? "" : "connect to see balance") : `${formatUnits(held, heldDecimals, buy ? 2 : 4)} ${buy ? "USDG" : symbol}`}</span>
        </span>
        <div className="relative mt-1.5">
          <input inputMode="decimal" placeholder="0.00" value={input.amount} onChange={(e) => set({ amount: e.target.value })} className="field pr-16" />
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">{buy ? "USDG" : symbol}</span>
        </div>
        {market?.caps && (buy ? market.caps.buy : market.caps.sell).maxOpen > 0n && (
          <p className="mt-1 text-[11px] text-faint">
            Limit {(buy ? market.caps.buy : market.caps.sell).minOrder > 0n && `${formatUnits((buy ? market.caps.buy : market.caps.sell).minOrder, heldDecimals, heldDecimals)} to `}
            {formatUnits((buy ? market.caps.buy : market.caps.sell).maxOrder, heldDecimals, buy ? 2 : 4)} {buy ? "USDG" : symbol} per order until the escrow is audited
          </p>
        )}
        <div className="mt-1.5 flex gap-1.5">
          {[25, 50, 100].map((s) => (
            <button key={s} type="button" disabled={!held} onClick={() => set({ amount: amountAt(s) })} className="rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-ink disabled:opacity-40">
              {s === 100 ? "Max" : `${s}%`}
            </button>
          ))}
        </div>
      </label>

      {input.kind === "dip" && <PriceField label="Buy at or below" value={input.entry} onChange={(v) => set({ entry: v })} chips={[-2, -5, -10]} priceAt={priceAt} current={market?.feedPrice} />}
      {input.kind === "breakout" && <PriceField label="Buy at or above" value={input.entry} onChange={(v) => set({ entry: v })} chips={[2, 5, 10]} priceAt={priceAt} current={market?.feedPrice} />}
      {(input.kind === "stop" || input.kind === "bracket") && (
        <PriceField label="Stop price" value={input.stop} onChange={(v) => set({ stop: v })} chips={[-2, -5, -10]} priceAt={priceAt} current={market?.feedPrice} />
      )}
      {(input.kind === "tp" || input.kind === "bracket") && (
        <PriceField label="Take-profit price" value={input.takeProfit} onChange={(v) => set({ takeProfit: v })} chips={[5, 10, 20]} priceAt={priceAt} current={market?.feedPrice} />
      )}
      {input.kind === "trail" && <TrailField value={input.trail} onChange={(v) => set({ trail: v })} current={market?.feedPrice} />}
      {folded && hasShakeout(input.kind) && (
        <ShakeoutCheck
          collapsible
          symbol={symbol}
          kind={input.kind === "trail" ? "trail" : "stop"}
          distancePct={distance?.pct}
          lifeHours={lifeHoursFor(expiryDays)}
          price={priceUsd}
          amount={Number.isFinite(Number(input.amount)) ? Number(input.amount) : undefined}
          onPick={(d) => (input.kind === "trail" ? set({ trail: String(d) }) : set({ stop: priceAt(-d) }))}
        />
      )}

      <details className="group mt-4 rounded-xl border border-line text-sm">
        <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-muted hover:text-ink">
          <span>Advanced</span>
          <span className="num text-xs">
            {formatBps(input.slippageBps)} slippage, {expiryDays === 1 ? "1 day" : `${expiryDays} days`}
            <span className="ml-2 inline-block transition-transform group-open:rotate-90">›</span>
          </span>
        </summary>
        <div className="grid grid-cols-2 gap-3 border-t border-line px-3 pb-3 pt-2.5">
          <label className="block">
            <span className="text-xs text-muted">Max slippage</span>
            <select value={input.slippageBps} onChange={(e) => set({ slippageBps: Number(e.target.value) })} className="field mt-1">
              {SLIPPAGE.filter((s) => !market || s <= market.maxSlippageBps).map((s) => (
                <option key={s} value={s}>
                  {formatBps(s)}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-xs text-muted">Expires after</span>
            <select value={expiryDays} onChange={(e) => ticket.setExpiryDays(Number(e.target.value))} className="field mt-1">
              {EXPIRY.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1 day" : `${d} days`}
                </option>
              ))}
            </select>
          </label>
        </div>
      </details>

      <EarningsNote
        symbol={symbol}
        kind={input.kind}
        expiryDays={expiryDays}
        options={EXPIRY}
        orderUsd={orderUsd}
        onExpiry={(d) => (ticket.setExpiryDays(d), setFailure(null), setCreated(null))}
      />

      {touched && check && check.errors.length > 0 && (
        <ul className="mt-4 space-y-1 text-sm text-warn">
          {check.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {touched && check && check.warnings.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm text-amber">
          {check.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <Floors check={check} market={market} className="mt-3" />

      {folded && (
        <details className="mt-4 rounded-xl border border-line text-sm">
          <summary className="cursor-pointer list-none px-3 py-2.5 text-muted hover:text-ink">How your order stays private</summary>
          <div className="border-t border-line px-3 pb-3 pt-2.5">
            <Steps kind={input.kind} />
          </div>
        </details>
      )}

      <label className="mt-4 flex items-start gap-2 text-sm text-muted">
        <input
          type="checkbox"
          checked={accepted}
          onChange={(e) => (setAccepted(e.target.checked), localStorage.setItem(DISCLAIMER_KEY, e.target.checked ? "yes" : "no"))}
          className="mt-0.5 accent-amber"
        />
        <span>
          I have read the{" "}
          <Link href="/docs/#timing" target="_blank" className="text-ink underline decoration-line-strong underline-offset-4">
            order timing and eligibility notes
          </Link>{" "}
          and accept the{" "}
          <Link href="/terms/" target="_blank" className="text-ink underline decoration-line-strong underline-offset-4">
            Terms
          </Link>
          . Orders fill only while the price feed is fresh, so a gap can fill well past the trigger.
        </span>
      </label>

      {wrongChain ? (
        <button onClick={() => switchChain({ chainId: chain.id })} className="btn-primary mt-4 h-11 w-full rounded-xl font-medium">
          Switch to {network.chainName}
        </button>
      ) : (
        <button onClick={submit} disabled={!ready} className="btn-primary mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl font-medium">
          {busy && <span className="spinner" />}
          {busy ? STEP_LABELS[step!] : !address ? "Connect a wallet to continue" : !accepted && touched ? "Read the notes first" : buy ? "Encrypt and place buy order" : "Encrypt and place order"}
        </button>
      )}

      {address && !buy && balance === 0n && network.testFunds && (
        <p className="mt-3 text-xs text-muted">
          No test {symbol} yet. The <ExtLink href={network.testFunds.url}>{network.testFunds.name}</ExtLink> gives {network.testFunds.perDay} per day.
        </p>
      )}
      {address && buy && usdgBalance === 0n && <p className="mt-3 text-xs text-muted">This wallet holds no {network.testWord}USDG yet. A filled sell order pays out USDG.</p>}
      {address && eth === 0n && (
        <p className="mt-2 text-xs text-warn">
          {network.testFunds ? (
            <>
              This wallet has no {network.networkWord} ETH for gas. Get some from the <ExtLink href={network.testFunds.url}>{network.testFunds.name}</ExtLink> first.
            </>
          ) : (
            `This wallet has no ETH for gas. You need a little ETH on ${network.chainName} for gas.`
          )}
        </p>
      )}
      {failure && <p className="mt-3 text-sm text-warn">{failure}</p>}
      {created && (
        <p className="mt-3 text-sm text-done">
          Order #{created.id.toString()} created. <ExtLink href={explorerTx(created.hash)}>View transaction</ExtLink>
        </p>
      )}
      <p className="mt-4 border-t border-line/60 pt-3 text-[11px] text-faint">
        Found a bug? DM <ExtLink href="https://x.com/mistlinefi">@mistlinefi</ExtLink> on X with the order number or transaction hash. Never post your trigger price, it is the part we keep hidden.
      </p>
    </section>
  );
}

/** Stop distances have a shakeout history to replay. A take-profit or a buy has none. */
const hasShakeout = (kind: TicketKind) => kind === "stop" || kind === "bracket" || kind === "trail";

/** The least each leg pays out at its trigger, from the same numbers the escrow will check. */
function Floors({ check, market, className = "" }: { check?: TicketCheck; market?: MarketState; className?: string }) {
  const selected = useSelectedMarket();
  if (!check || check.minOuts.length === 0 || !market) return null;
  const feed = market.fresh && market.feedOk ? market.feedPrice : undefined;
  return (
    <div className={`num space-y-0.5 text-xs text-ink ${className}`}>
      {check.legs.map((leg: OrderParams, i: number) => (
        <span key={i} className="block">
          {describeMinOut(leg, check.minOuts[i], market.usdgDecimals, feed, market.tokenDecimals, selected.symbol)}
        </span>
      ))}
    </div>
  );
}

/** What happens after the click, and what the chain can see meanwhile. */
function Steps({ kind }: { kind: TicketKind }) {
  const symbol = useSelectedMarket().symbol;
  const buy = isBuyTicket(kind);
  return (
    <>
      <ol className="space-y-1.5 text-muted">
        <li>1. Your price is encrypted here to the key the attested agent holds. Only the agent can read it.</li>
        <li>2. Your {buy ? "USDG" : symbol} moves into the escrow contract. You can cancel and take it back at any time.</li>
        <li>
          3.{" "}
          {kind === "trail"
            ? "The agent tracks the highest Chainlink price since your order. When the price falls your trail below it, the agent sells, and the escrow reads that peak from the feed and checks the trail and the slippage onchain."
            : buy
              ? `When the Chainlink price reaches your level, the agent buys ${symbol} from the pool with your USDG, and the escrow checks the price, the level and the slippage onchain. The ${symbol} goes straight to your wallet.`
              : "When the Chainlink price crosses your trigger, the agent sells into the pool and the escrow checks the price, the trigger and the slippage onchain."}
        </li>
      </ol>
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-line pt-3 text-xs">
        <dt className="text-faint">Public</dt>
        <dd className="text-muted">
          That you escrowed {buy ? "USDG to buy" : ""} {symbol}, how much, and the expiry{kind === "bracket" ? ", and that the order has two legs" : ""}.
        </dd>
        <dt className="text-faint">Hidden</dt>
        <dd className="text-muted">{buy ? "The price, and whether it waits for a dip or a breakout," : "The price, the order type"} and the slippage, until the fill.</dd>
      </dl>
    </>
  );
}

/** Left column from 1024 px: the shakeout check for stop distances and the steps, next to the ticket. */
function Guide({ ticket, market }: { ticket: TicketState; market?: MarketState }) {
  const { input, expiryDays } = ticket;
  const symbol = useSelectedMarket().symbol;
  const priceUsd = market ? Number(market.feedPrice) / 1e8 : undefined;
  const distance = ticketDistance(input.kind, input.stop, input.trail, priceUsd);
  const priceAt = (pct: number) => (market ? ((Number(market.feedPrice) / 1e8) * (1 + pct / 100)).toFixed(2) : "");
  const set = (patch: Partial<TicketInput>) => ticket.setInput({ ...input, ...patch });
  const shakeout = hasShakeout(input.kind);
  return (
    <section>
      <SectionTitle index="01" title="Before you place" />
      <div className={`grid gap-4 ${shakeout ? "xl:grid-cols-2" : ""}`}>
        {shakeout && (
          <ShakeoutCheck
            symbol={symbol}
            kind={input.kind === "trail" ? "trail" : "stop"}
            distancePct={distance?.pct}
            lifeHours={lifeHoursFor(expiryDays)}
            price={priceUsd}
            amount={Number.isFinite(Number(input.amount)) ? Number(input.amount) : undefined}
            onPick={(d) => (input.kind === "trail" ? set({ trail: String(d) }) : set({ stop: priceAt(-d) }))}
            flush
          />
        )}
        <div className="rounded-xl border border-line bg-bg/60 p-4 text-sm">
          <div className="mb-2 text-xs uppercase tracking-wider text-faint">What happens next</div>
          <Steps kind={input.kind} />
        </div>
      </div>
    </section>
  );
}

/**
 * Floating button that opens the copilot. Both stay mounted and animate between states through
 * `data-open` (CSS in globals.css), so the chat survives a close. A closed panel is
 * `visibility: hidden` once its exit transition ends, which also takes it out of the tab order.
 */
function CopilotDock(props: { market?: MarketState; balance?: bigint; usdgBalance?: bigint; onUse: (ticket: TicketInput, expiryDays: number) => void }) {
  const [open, setOpen] = useState(false);
  const fabRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      if (wasOpen.current) fabRef.current?.focus({ preventScroll: true });
      return;
    }
    wasOpen.current = true;
    // Focus the question field with a mouse or pen only, so a phone keyboard does not cover the sheet.
    const focus = window.matchMedia("(pointer: fine)").matches
      ? setTimeout(() => popRef.current?.querySelector<HTMLInputElement>("form input")?.focus({ preventScroll: true }), 200)
      : undefined;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(focus);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <>
      <button
        ref={fabRef}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        tabIndex={open ? -1 : 0}
        data-open={open || undefined}
        className="copilot-fab"
      >
        <span className="sealed" aria-hidden />
        Ask the private copilot
      </button>
      <div ref={popRef} role="dialog" aria-modal="false" aria-label="Private copilot" data-open={open || undefined} className="copilot-pop" data-lenis-prevent>
        <CopilotPanel
          market={props.market}
          balance={props.balance}
          usdgBalance={props.usdgBalance}
          onClose={() => setOpen(false)}
          onUse={(ticket, days) => {
            props.onUse(ticket, days);
            setOpen(false);
          }}
        />
      </div>
    </>
  );
}

function PriceField(props: { label: string; value: string; onChange: (v: string) => void; chips: number[]; priceAt: (pct: number) => string; current?: bigint }) {
  return (
    <label className="mt-4 block text-sm">
      <span className="flex justify-between text-muted">
        <span>{props.label}</span>
        <span className="num text-xs">{props.current ? `now $${formatPrice(props.current)}` : ""}</span>
      </span>
      <div className="relative mt-1.5">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted">$</span>
        <input inputMode="decimal" placeholder="0.00" value={props.value} onChange={(e) => props.onChange(e.target.value)} className="field pl-7" />
      </div>
      <div className="mt-1.5 flex gap-1.5">
        {props.chips.map((pct) => (
          <button key={pct} type="button" disabled={!props.current} onClick={() => props.onChange(props.priceAt(pct))} className="num rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-ink disabled:opacity-40">
            {pct > 0 ? `+${pct}%` : `${pct}%`}
          </button>
        ))}
      </div>
    </label>
  );
}

function TrailField(props: { value: string; onChange: (v: string) => void; current?: bigint }) {
  const trail = Number(percentText(props.value));
  const firesAt =
    props.current !== undefined && Number.isFinite(trail) && trail > 0 && trail < 100
      ? legTriggerNow({ kind: 2, triggerPrice: 0n, slippageBps: 0, trailBps: Math.round(trail * 100) }, props.current)
      : undefined;
  return (
    <label className="mt-4 block text-sm">
      <span className="flex justify-between text-muted">
        <span>Trail below the peak</span>
        <span className="num text-xs">{firesAt !== undefined ? `fires at $${formatPrice(firesAt)} if no new high` : ""}</span>
      </span>
      <div className="relative mt-1.5">
        <input inputMode="decimal" placeholder="5" value={props.value} onChange={(e) => props.onChange(e.target.value)} className="field pr-10" />
        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">%</span>
      </div>
      <div className="mt-1.5 flex gap-1.5">
        {[3, 5, 10].map((pct) => (
          <button key={pct} type="button" onClick={() => props.onChange(String(pct))} className="num rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-ink">
            {pct}%
          </button>
        ))}
      </div>
    </label>
  );
}

function OrdersPanel(props: { owner?: Address; orders?: OrderRecord[]; market?: MarketState; loading: boolean; error: Error | null }) {
  const selected = useSelectedMarket();
  const { owner, orders, market } = props;
  const { data: wallet } = useWalletClient();
  const queryClient = useQueryClient();
  const [secrets, setSecrets] = useState<Record<string, LegSecret>>({});
  const [cancelling, setCancelling] = useState<bigint | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { agentUp } = useAgents();
  useEffect(() => setSecrets(owner ? loadSecrets(owner) : {}), [owner, orders]);

  const mine = owner ? (orders ?? []).filter((o) => o.owner.toLowerCase() === owner.toLowerCase()) : [];
  // The slippage limit the escrow stored with each open order (audit V6-12), to tell an order that can never fill.
  const openIds = mine.filter((o) => o.status === STATUS_OPEN).map((o) => o.id);
  const limitsQ = useQuery({ queryKey: ["orderLimits", openIds.map(String).join(",")], queryFn: () => readOrderSlippageLimits(openIds), enabled: openIds.length > 0, refetchInterval: POLL });

  async function cancel(id: bigint) {
    if (!wallet || !owner) return;
    setCancelling(id);
    setFailure(null);
    try {
      await cancelOrder(wallet, owner, id);
      await Promise.all([refreshOrders(queryClient, (orders) => orders.some((o) => o.id === id && !!o.cancelledTx)), queryClient.invalidateQueries({ queryKey: ["balances"] })]);
    } catch (error) {
      setFailure(explain(error));
    } finally {
      setCancelling(null);
    }
  }

  function download() {
    if (!owner) return;
    const url = URL.createObjectURL(new Blob([exportSecrets(owner)], { type: "application/json" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `mistline-triggers-${owner.slice(2, 8)}.json` });
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section>
      <SectionTitle index="02" title="Your orders">
        {owner && Object.keys(secrets).length > 0 && (
          <button onClick={download} className="text-xs text-muted underline decoration-line-strong underline-offset-4 hover:text-ink">
            Back up triggers
          </button>
        )}
      </SectionTitle>
      {!owner && <p className="card p-5 text-sm text-muted">Connect a wallet to see its orders. Other people's triggers are never shown, only fills.</p>}
      {owner && props.loading && <p className="card p-5 text-sm text-muted">Reading orders from the escrow</p>}
      {props.error && <ErrorLine>Order read failed, retrying: {props.error.message.split("\n")[0]}</ErrorLine>}
      {owner && orders && mine.length === 0 && <p className="card p-5 text-sm text-muted">No orders from this wallet yet.</p>}
      {failure && <p className="mb-3 text-sm text-warn">{failure}</p>}
      <ul className="space-y-3">
        {mine.map((o) => {
          // Gate states are read for the selected market only, so an order of another market shows its plain open state.
          const sameMarket = o.token.toLowerCase() === selected.token.toLowerCase();
          const chainNow = market?.chainNow ?? BigInt(Math.floor(Date.now() / 1000));
          const s = orderStatus(o.status, o.expiry, chainNow, sameMarket ? market : undefined, agentUp, o.buy);
          const legs = o.commitments.map((c) => secrets[c.toLowerCase()]);
          const usdgDecimals = market?.usdgDecimals ?? 6;
          const tokenDecimals = market?.tokenDecimals ?? 18;
          const symbol = symbolFor(o.token);
          const out = o.buy ? { decimals: tokenDecimals, unit: symbol, digits: 4 } : { decimals: usdgDecimals, unit: "USDG", digits: 2 };
          const dead = openSlippageProblem(o.status, o.expiry, chainNow, legs, limitsQ.data?.get(o.id), o.buy ? "USDG" : symbol);
          const deadAll = dead?.neverFills === true;
          return (
            <li key={o.id.toString()} className="card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <span className="num text-sm text-faint">#{o.id.toString()}</span>
                  <span className="num">{o.buy ? `${formatUnits(o.amount, usdgDecimals, 2, 2)} USDG` : `${formatUnits(o.amount, tokenDecimals)} ${symbol}`}</span>
                  <span className="text-sm text-muted">
                    {o.commitments.length === 2 ? "Bracket" : legs[0] ? kindLabel(legs[0].kind) : o.buy ? `Buy ${symbol}` : "Single leg"}
                  </span>
                </div>
                <Pill tone={deadAll ? "warn" : s.tone}>{deadAll ? "Cannot fill" : s.label}</Pill>
              </div>
              <div className="mt-3 grid gap-1 text-sm">
                {o.executed ? (
                  <>
                    <span>
                      {legText(o.executed.kind, o.executed.triggerPrice, o.executed.trailBps, o.executed.peakPrice)} filled at feed <span className="num">${formatPrice(o.executed.feedPrice)}</span>
                    </span>
                    <span className="text-muted">
                      Received{" "}
                      <span className="num text-done">
                        {formatUnits(o.executed.amountOut, out.decimals, out.digits, out.digits)} {out.unit}
                      </span>
                      , floor <span className="num">{formatUnits(o.executed.minOut, out.decimals, out.digits, out.digits)}</span>
                    </span>
                  </>
                ) : (
                  legs.map((leg, i) =>
                    leg ? (
                      <span key={i} className="num">
                        {legText(leg.kind, BigInt(leg.triggerPrice), leg.trailBps ?? 0)} <span className="font-sans text-xs text-faint">only in this browser</span>
                      </span>
                    ) : (
                      <span key={i} className="text-muted">
                        <span className="sealed mr-2" /> Trigger sealed. Its record is not in this browser.
                      </span>
                    ),
                  )
                )}
                {dead ? <span className="text-sm text-warn">{dead.message}</span> : null}
                {!deadAll && <span className="text-xs text-faint">{s.detail}</span>}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                <span>Expires {formatUtc(o.expiry)}</span>
                <ExtLink href={explorerTx(o.createdTx)}>Created {shortHex(o.createdTx)}</ExtLink>
                {o.executed && <ExtLink href={explorerTx(o.executed.tx)}>Fill {shortHex(o.executed.tx)}</ExtLink>}
                {o.cancelledTx && <ExtLink href={explorerTx(o.cancelledTx)}>Cancel {shortHex(o.cancelledTx)}</ExtLink>}
                {s.canCancel && (
                  <button onClick={() => cancel(o.id)} disabled={cancelling !== null} className="ml-auto rounded-lg border border-line px-3 py-1 text-ink hover:border-warn hover:text-warn disabled:opacity-40">
                    {cancelling === o.id ? "Cancelling" : "Cancel and withdraw"}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
