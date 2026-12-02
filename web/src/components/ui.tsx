import type { Tone } from "@/lib/status";

const TONES: Record<Tone, string> = {
  live: "text-live border-live/30 bg-live/10",
  wait: "text-amber border-amber/30 bg-amber/10",
  done: "text-done border-done/30 bg-done/10",
  warn: "text-warn border-warn/30 bg-warn/10",
  muted: "text-muted border-line-strong bg-raised",
};

// `wrap` is for sentences in narrow columns, which would otherwise push a phone screen sideways.
export function Pill({ tone, wrap, children }: { tone: Tone; wrap?: boolean; children: React.ReactNode }) {
  const shape = wrap ? "max-w-full rounded-xl" : "whitespace-nowrap rounded-full";
  return <span className={`inline-flex items-center gap-1.5 ${shape} border px-2.5 py-0.5 text-xs font-medium ${TONES[tone]}`}>{children}</span>;
}

export function Dot({ tone }: { tone: Tone }) {
  const color = { live: "bg-live", wait: "bg-amber", done: "bg-done", warn: "bg-warn", muted: "bg-faint" }[tone];
  return <span className={`inline-block h-1.5 w-1.5 rounded-full ${color}`} />;
}

export function ExtLink({ href, children, className = "" }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={`underline decoration-line-strong underline-offset-4 hover:decoration-amber ${className}`}>
      {children}
    </a>
  );
}

export function SectionTitle({ index, title, children }: { index: string; title: string; children?: React.ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
      <h2 data-ch={title} className="font-display text-2xl leading-tight tracking-tight">
        <span className="num mr-2 align-[0.2em] text-xs text-faint">{index}</span>
        {title}
      </h2>
      {children}
    </div>
  );
}

export function Fact({ label, children, mono = false }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3 border-b border-line py-2.5 text-sm last:border-b-0">
      <dt className="text-muted">{label}</dt>
      <dd className={`min-w-0 break-words ${mono ? "num text-[0.8rem]" : ""}`}>{children}</dd>
    </div>
  );
}

export function Skeleton({ className = "h-4 w-24" }: { className?: string }) {
  return <span className={`inline-block animate-pulse rounded bg-raised ${className}`} />;
}

export function ErrorLine({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-warn">{children}</p>;
}
