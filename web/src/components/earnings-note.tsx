"use client";

import { useQuery } from "@tanstack/react-query";

import { earningsNote, fetchEarnings, longestExpiryBefore } from "@/lib/earnings";
import type { TicketKind } from "@/lib/ticket";

/** One read per symbol for the ticket and the copilot. The answer changes at most daily. */
export function useEarnings(symbol: string) {
  return useQuery({ queryKey: ["earnings", symbol], queryFn: () => fetchEarnings(symbol), staleTime: 3_600_000, retry: 1 });
}

/**
 * Shown under the ticket when the order would still be open on the next report day. It explains
 * what a gap past the trigger means and offers the longest expiry that ends before the report.
 * It never says which expiry to pick.
 */
export function EarningsNote(props: { symbol: string; kind: TicketKind; expiryDays: number; options: readonly number[]; orderUsd?: number; onExpiry: (days: number) => void }) {
  const q = useEarnings(props.symbol);
  const now = Date.now();
  const note = earningsNote(q.data, { kind: props.kind, expiryDays: props.expiryDays, nowMs: now, orderUsd: props.orderUsd });
  if (!note) return null;
  const before = longestExpiryBefore(q.data?.next ?? null, props.options, now);
  return (
    <div className="mt-4 rounded-xl border border-amber/40 bg-amber/5 p-3 text-sm" role="note" aria-label="Earnings while this order is open">
      <p className="font-medium text-ink">{note.headline}</p>
      {note.lines.map((l) => (
        <p key={l} className="mt-1 text-xs text-muted">
          {l}
        </p>
      ))}
      {before !== undefined && (
        <button
          type="button"
          onClick={() => props.onExpiry(before)}
          className="mt-2 rounded-lg border border-line-strong px-3 py-1 text-xs hover:border-amber hover:text-ink"
        >
          Expire after {before === 1 ? "1 day" : `${before} days`} instead, before the report
        </button>
      )}
      <p className="mt-2 text-[11px] text-faint">Dates and prices: {q.data?.source}.</p>
    </div>
  );
}
