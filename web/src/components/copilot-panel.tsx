"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { checkProposal, parseReply, systemPrompt, type Proposal } from "@/lib/copilot";
import { earningsLines } from "@/lib/earnings";
import { COMPARE_PCTS, lifeHoursFor, replay, summaryLines } from "@/lib/shakeout";
import { askCopilot, type ChatMessage, type CopilotStep } from "@/lib/copilot-client";
import { deployment } from "@/lib/deployment";
import type { MarketState } from "@/lib/escrow";
import { isBuyTicket, type TicketInput } from "@/lib/ticket";
import { formatBps } from "@/lib/units";

import { useEarnings } from "./earnings-note";
import { useSelectedMarket } from "./market-context";
import { useCandles } from "./shakeout-check";
import { Pill } from "./ui";

const HISTORY = 8;
const STEP_TEXT: Record<CopilotStep, string> = {
  sending: "Verifying the NEAR AI enclave, then sending your message encrypted to it",
  checking: "Checking that the enclave signed the answer",
};
const EXAMPLES = ["Protect all my TSLA with a 6% trailing stop", "Stop at 370 and take profit at 430 on half my TSLA", "Buy 50 USDG of TSLA if it dips to 360", "How often did a 5% stop get shaken out lately?"];

interface Turn {
  role: "user" | "assistant";
  raw: string;
  proposals: Proposal[];
  dropped: number;
  message: string;
}

function title(p: Proposal): string {
  if (p.kind === "stop") return `Stop-loss $${p.stop}`;
  if (p.kind === "tp") return `Take-profit $${p.takeProfit}`;
  if (p.kind === "trail") return `Trailing stop ${p.trail}%`;
  if (p.kind === "dip") return `Buy on dip at $${p.entry}`;
  if (p.kind === "breakout") return `Buy on breakout at $${p.entry}`;
  return `Bracket: stop $${p.stop}, take-profit $${p.takeProfit}`;
}

export function CopilotPanel(props: {
  market?: MarketState;
  balance?: bigint;
  usdgBalance?: bigint;
  onUse: (ticket: TicketInput, expiryDays: number) => void;
  onClose?: () => void;
}) {
  const { market, balance, usdgBalance } = props;
  const symbol = useSelectedMarket().symbol;
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [step, setStep] = useState<CopilotStep | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  // Block body on purpose: scrollIntoView can return a promise in current browsers, and an effect
  // that returns anything but a function crashes React on the next run.
  useEffect(() => {
    // Nothing to follow before the first message. The closed panel still has a layout box, so an
    // early scroll could move the page instead.
    if (turns.length === 0 && !step) return;
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [turns.length, step]);

  const candles = useCandles(symbol);
  const history = useMemo(() => {
    if (!candles.data || candles.data.length < 200) return undefined;
    const life = lifeHoursFor(7);
    return (["stop", "trail"] as const).flatMap((kind) =>
      summaryLines(symbol, kind, COMPARE_PCTS.map((d) => replay(candles.data, { kind, distancePct: d, lifeHours: life })), life),
    );
  }, [candles.data, symbol]);
  const earnings = useEarnings(symbol);
  const feedPrice = market && market.fresh && market.feedOk ? market.feedPrice : undefined;
  const facts = market
    ? { feedPrice, lastFeedPrice: market.feedOk ? market.feedPrice : undefined, maxSlippageBps: market.maxSlippageBps, priceScale: market.priceScale, tokenDecimals: market.tokenDecimals, usdgDecimals: market.usdgDecimals, balance, usdgBalance, caps: market.caps }
    : undefined;

  async function send(content: string) {
    const question = content.trim();
    if (!question || step || !market) return;
    setFailure(null);
    setText("");
    const next: Turn[] = [...turns, { role: "user", raw: question, proposals: [], dropped: 0, message: question }];
    setTurns(next);
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt({ symbol, feedPrice, balance, usdgBalance, usdgDecimals: market.usdgDecimals, tokenDecimals: market.tokenDecimals, maxSlippageBps: market.maxSlippageBps, history, earnings: earningsLines(earnings.data) }) },
      ...next.slice(-HISTORY).map((t) => ({ role: t.role, content: t.raw })),
    ];
    try {
      const { text: answer } = await askCopilot(messages, setStep);
      const parsed = parseReply(answer);
      setTurns([...next, { role: "assistant", raw: answer, ...parsed }]);
    } catch (error) {
      setFailure(error instanceof Error ? error.message.split("\n")[0].slice(0, 240) : "The copilot did not answer");
    } finally {
      setStep(null);
    }
  }

  return (
    <section className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-[1.5rem] leading-tight tracking-tight">Private copilot</h2>
          <Pill tone="live" wrap>
            Encrypted to a NEAR AI enclave
          </Pill>
        </div>
        {props.onClose && (
          <button onClick={props.onClose} aria-label="Close the copilot" className="-mr-1 rounded-lg px-2 py-1 text-lg leading-none text-muted hover:text-ink">
            ×
          </button>
        )}
      </div>
      <p className="mt-2 text-sm text-muted">
        Say how you want to exit or buy in and it drafts the order. Your message is encrypted in this browser to a model running in an attested NEAR AI enclave, and every
        answer must carry the enclave&apos;s signature. It never gives investment advice, and you check and sign every order yourself.
      </p>

      {turns.length > 0 && (
        <ol className="mt-4 space-y-3">
          {turns.map((t, i) =>
            t.role === "user" ? (
              <li key={i} className="ml-auto max-w-[85%] rounded-xl bg-raised px-3 py-2 text-sm">
                {t.message}
              </li>
            ) : (
              <li key={i} className="max-w-[95%] space-y-2 text-sm">
                {t.message && <p className="whitespace-pre-wrap text-ink">{t.message}</p>}
                {t.proposals.map((p, j) => {
                  const checked = facts ? checkProposal(p, facts) : undefined;
                  const error = checked?.check.errors[0];
                  return (
                    <div key={j} className="rounded-xl border border-line bg-bg/60 p-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="num font-medium">{title(p)}</span>
                        <span className="num text-xs text-muted">
                          {checked?.ticket.amount ?? p.amount} {isBuyTicket(p.kind) ? "USDG" : symbol}, {formatBps(p.slippageBps)} slippage, {p.expiryDays === 1 ? "1 day" : `${p.expiryDays} days`}
                        </span>
                      </div>
                      {p.why && <p className="mt-1 text-xs text-muted">{p.why}</p>}
                      {error ? (
                        <p className="mt-2 text-xs text-warn">{error}</p>
                      ) : (
                        <button
                          onClick={() => checked && props.onUse(checked.ticket, p.expiryDays)}
                          className="mt-2 rounded-lg border border-line-strong px-3 py-1 text-xs hover:border-amber hover:text-ink"
                        >
                          Load into the ticket
                        </button>
                      )}
                    </div>
                  );
                })}
                {t.dropped > 0 && <p className="text-xs text-faint">{t.dropped} draft order(s) did not match the order format and were left out.</p>}
              </li>
            ),
          )}
        </ol>
      )}

      {step && <p className="mt-3 text-xs text-amber">{STEP_TEXT[step]}</p>}
      {failure && <p className="mt-3 text-sm text-warn">{failure}</p>}

      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`For example: ${EXAMPLES[0]}`} maxLength={500} className="field flex-1" />
        <button type="submit" disabled={!text.trim() || !!step || !market} className="btn-primary rounded-xl px-4 text-sm font-medium disabled:opacity-40">
          Ask
        </button>
      </form>
      {turns.length === 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {EXAMPLES.map((e) => (
            <button key={e} type="button" disabled={!!step || !market} onClick={() => void send(e)} className="rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-ink disabled:opacity-40">
              {e}
            </button>
          ))}
        </div>
      )}
      <p className="mt-3 text-xs text-faint">The conversation lives only in this tab. Closing the tab clears the chat, closing this panel keeps it.</p>
      <div ref={endRef} />
    </section>
  );
}
