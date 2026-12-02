"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { COMPARE_PCTS, fetchCandles, pct, replay, share, type ShakeoutKind, type ShakeoutResult } from "@/lib/shakeout";

/** Hourly candles for the ticker, fetched once per visit and shared by the ticket and the copilot. */
export function useCandles(symbol: string) {
  return useQuery({ queryKey: ["candles", symbol], queryFn: () => fetchCandles(symbol, 90), staleTime: 30 * 60_000, gcTime: 60 * 60_000, retry: 1 });
}

/** "An 8% stop", "An 11% stop", "A 5% stop": the article follows how the number is spoken. */
export const article = (d: number) => (/^(8|11|18)(\.|$)|^8\d/.test(String(d)) ? "An" : "A");

const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: x >= 100 ? 0 : 2 })}`;

function Bar({ r, mine, onPick }: { r: ShakeoutResult; mine: boolean; onPick?: () => void }) {
  const shake = share(r.shakeouts, r.placements);
  const down = share(r.stayedDown, r.placements);
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={!onPick}
      aria-label={`${r.distancePct}%: shakeout ${pct(shake)}, still below ${pct(down)}`}
      className={`group grid w-full grid-cols-[3.25rem_minmax(0,1fr)_3rem] items-center gap-2 rounded-md px-1.5 py-1 text-left ${mine ? "bg-raised" : "hover:bg-raised/60"}`}
    >
      <span className={`num text-xs ${mine ? "text-ink" : "text-muted"}`}>
        {r.distancePct}%{mine ? " you" : ""}
      </span>
      <span className="flex h-2.5 overflow-hidden rounded-full bg-line" aria-hidden>
        <span className="h-full bg-amber" style={{ width: `${shake * 100}%` }} />
        <span className="h-full bg-warn/70" style={{ width: `${down * 100}%` }} />
      </span>
      <span className="num text-right text-xs text-ink">{pct(shake)}</span>
    </button>
  );
}

export function ShakeoutCheck(props: {
  symbol: string;
  kind: ShakeoutKind;
  /** The ticket's distance in percent, if it has one. */
  distancePct?: number;
  lifeHours: number;
  /** Current price in USD, for the dollar line. */
  price?: number;
  /** Token amount on the ticket, if valid. */
  amount?: number;
  onPick: (distancePct: number) => void;
  /** Folded to one summary line until tapped, for the phone ticket. */
  collapsible?: boolean;
  /** No top margin, for a grid cell. */
  flush?: boolean;
}) {
  const candles = useCandles(props.symbol);
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => {
    if (!candles.data || candles.data.length < 200) return undefined;
    // A stop typed from a chip rounds to cents, so 5% can come back as 4.99%: let the user's own
    // distance stand in for a comparison row that close to it.
    const own = props.distancePct;
    const pcts: number[] = COMPARE_PCTS.filter((p) => own === undefined || Math.abs(p - own) >= 0.05);
    if (own !== undefined) pcts.push(own);
    return pcts.sort((a, b) => a - b).map((d) => replay(candles.data, { kind: props.kind, distancePct: d, lifeHours: props.lifeHours }));
  }, [candles.data, props.kind, props.distancePct, props.lifeHours]);

  const mine = rows?.find((r) => r.distancePct === props.distancePct);
  const life = props.lifeHours === 24 ? "1 day" : `${props.lifeHours / 24} days`;
  const what = props.kind === "trail" ? "trail" : "stop";
  const position = props.price && props.amount && props.amount > 0 ? props.price * props.amount : undefined;
  const sized = position ?? 5_000;

  if (props.collapsible && !open) {
    return (
      <button type="button" onClick={() => setOpen(true)} aria-expanded={false} className="mt-3 flex w-full items-center justify-between gap-2 rounded-xl border border-line bg-bg/60 px-3 py-2.5 text-left text-xs" data-shakeout>
        <span className="min-w-0">
          <span className="uppercase tracking-wider text-faint">Shakeout check</span>
          <span className="num ml-2 text-muted">
            {mine ? (
              <>
                {mine.distancePct}% {what}: hit <span className="text-ink">{pct(share(mine.hits, mine.placements))}</span>, back above{" "}
                <span className="text-amber">{pct(share(mine.shakeouts, mine.placements))}</span>
              </>
            ) : candles.error ? (
              "not available now"
            ) : (
              `how often each ${what} got shaken out`
            )}
          </span>
        </span>
        <span className="text-muted" aria-hidden>
          ›
        </span>
      </button>
    );
  }

  return (
    <div className={`${props.flush ? "" : "mt-3 "}rounded-xl border border-line bg-bg/60 p-3 text-sm`} data-shakeout>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs uppercase tracking-wider text-faint">Shakeout check</span>
        <span className="num text-[11px] text-faint">{props.symbol}, last 90 days</span>
      </div>
      {candles.isPending && <p className="mt-2 text-xs text-muted">Loading 90 days of hourly prices...</p>}
      {candles.error && <p className="mt-2 text-xs text-warn">Price history is not available right now, so the check is skipped. The order works the same.</p>}
      {rows && (
        <>
          <p className="mt-2 text-[13px] leading-snug text-muted">
            {mine ? (
              <>
                {article(mine.distancePct)} {mine.distancePct}% {what} placed at any hour of the last 90 days and left open {life} was hit in{" "}
                <span className="num text-ink">{pct(share(mine.hits, mine.placements))}</span> of {mine.placements.toLocaleString("en-US")} tries. In{" "}
                <span className="num text-amber">{pct(share(mine.shakeouts, mine.placements))}</span> the price was back above the level within a day.
              </>
            ) : (
              <>How often each {what} distance, left open {life}, was hit by a swing that came back above it within a day. Tap a row to use it.</>
            )}
          </p>
          <div className="mt-2 space-y-0.5">
            {rows.map((r) => (
              <Bar key={r.distancePct} r={r} mine={r.distancePct === props.distancePct} onPick={r.distancePct === props.distancePct ? undefined : () => props.onPick(r.distancePct)} />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-faint">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-amber" /> hit, then back above within a day
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-warn/70" /> hit and still below
            </span>
          </div>
          {mine && (
            <p className="num mt-2 text-xs text-muted">
              {position ? `On your ${usd(sized)}` : `On ${usd(sized)}`}{" "}
              {props.kind === "trail" ? (
                <>
                  a hit sells {mine.distancePct}% below the peak, about <span className="text-ink">{usd((sized * mine.distancePct) / 100)}</span> at today&apos;s price.
                </>
              ) : (
                <>
                  a hit at {mine.distancePct}% sells about <span className="text-ink">{usd((sized * mine.distancePct) / 100)}</span> below today&apos;s price.
                </>
              )}
            </p>
          )}
          <p className="mt-2 text-[11px] leading-snug text-faint">
            Hourly prices of the {props.symbol} perp on Hyperliquid, which trades around the clock and can dip lower than the Chainlink feed the escrow checks, so read these as an upper bound. Past swings do not predict
            future ones. Only the ticker goes to Hyperliquid, your level stays in this browser.
          </p>
        </>
      )}
    </div>
  );
}
