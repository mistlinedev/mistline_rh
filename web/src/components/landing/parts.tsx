"use client";

import { useQuery } from "@tanstack/react-query";
import { KIND_TRAILING_STOP } from "@veilstop/shared";
import { useEffect, useRef, useState } from "react";

import { explorerTx, network } from "@/lib/deployment";
import { readOrders, type OrderRecord } from "@/lib/escrow";
import { STATUS_CANCELLED, STATUS_EXECUTED } from "@/lib/status";
import { formatPrice, formatUnits, shortHex } from "@/lib/units";

const USDG_DECIMALS = 6;
const TOKEN_DECIMALS = 18;
const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function useOrders() {
  return useQuery({ queryKey: ["orders"], queryFn: readOrders, refetchInterval: 30_000 });
}

function revealed(o: OrderRecord): string | null {
  const x = o.executed;
  if (!x) return null;
  const what = x.kind === KIND_TRAILING_STOP ? `trail ${x.trailBps / 100}% from $${formatPrice(x.peakPrice)}` : `trigger $${formatPrice(x.triggerPrice)}`;
  return `${what} · sold ${formatUnits(x.amountOut, USDG_DECIMALS, 2, 2)} USDG`;
}

/** A slow ticker of the escrow's real orders along the bottom of the hero. */
export function Marquee() {
  const orders = useOrders();
  const items = (orders.data ?? []).slice(0, 6).map((o) => {
    const head = `#${o.id} ${shortHex(o.commitments[0], 8, 6)}`;
    if (o.status === STATUS_EXECUTED) return { k: o.id.toString(), tag: "FILLED", text: `${head} · revealed at the fill: ${revealed(o)}` };
    if (o.status === STATUS_CANCELLED) return { k: o.id.toString(), tag: "CANCELLED", text: `${head} · never published` };
    return { k: o.id.toString(), tag: "SEALED", text: head, sealed: true };
  });
  if (!items.length) return <div className="lp-marquee" aria-hidden="true" />;
  const loop = [...items, ...items, ...items, ...items];
  return (
    <div className="lp-marquee" aria-hidden="true">
      <div>
        {loop.map((it, i) => (
          <span key={`${it.k}-${i}`}>
            <b className={it.tag === "FILLED" ? "text-amber" : it.tag === "SEALED" ? "text-mist" : "text-faint"}>{it.tag}</b> {it.text} {it.sealed && <i className="sealed" />}
          </span>
        ))}
        <span>ESCROW v2 · {network.chainName.toUpperCase()}</span>
      </div>
    </div>
  );
}

/** Blur-to-sharp as each `[data-emerge]` element scrolls in, like shapes coming out of the fog. */
export function Emerge() {
  useEffect(() => {
    if (reduced()) return;
    let raf = 0;
    let lastY = -1;
    function tick() {
      raf = requestAnimationFrame(tick);
      const y = window.scrollY;
      if (y === lastY) return;
      lastY = y;
      const vh = window.innerHeight;
      document.querySelectorAll<HTMLElement>("[data-emerge]").forEach((el) => {
        const k = clamp((vh * 0.92 - el.getBoundingClientRect().top) / (vh * 0.42));
        el.style.filter = k >= 1 ? "" : `blur(${((1 - k) * 12).toFixed(1)}px)`;
        el.style.opacity = String(0.08 + 0.92 * k);
        el.style.transform = k >= 1 ? "" : `translateY(${((1 - k) * 24).toFixed(1)}px)`;
      });
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return null;
}

type Lens = "chain" | "agent";
const LENS_NOTE: Record<Lens, string> = {
  chain: "This is all anyone reading Robinhood Chain gets: an amount and a hash. The light finds nothing more, because the trigger was never published. A filled order shows its trigger, since the fill reveals it.",
  agent: "Inside its Intel TDX enclave the agent decrypts every open trigger and watches the price. Nobody outside the enclave can read them.",
};

/** The escrow's real orders under fog, with a lantern that follows the pointer. */
export function LanternBook() {
  const orders = useOrders();
  const [lens, setLens] = useState<Lens>("chain");
  const box = useRef<HTMLDivElement>(null);
  const rows = (orders.data ?? []).slice(0, 4);

  useEffect(() => {
    const found = box.current;
    if (!found) return;
    const el: HTMLDivElement = found;
    let tx = 0.5, ty = 0.45, x = 0.5, yy = 0.45, moved = -1e9, raf = 0, on = false;
    const io = new IntersectionObserver(([e]) => {
      on = e.isIntersecting;
      if (on && !raf) raf = requestAnimationFrame(tick);
    });
    io.observe(el);
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      tx = (e.clientX - r.left) / r.width;
      ty = (e.clientY - r.top) / r.height;
      moved = performance.now();
    };
    el.addEventListener("pointermove", move);
    function tick(now: number) {
      if (!on) {
        raf = 0;
        return;
      }
      raf = requestAnimationFrame(tick);
      // Without a pointer the lantern wanders slowly across the table.
      if (now - moved > 3500 && !reduced()) {
        tx = 0.5 + 0.36 * Math.sin(now / 2700);
        ty = 0.45 + 0.26 * Math.sin(now / 1900);
      }
      x += (tx - x) * 0.12;
      yy += (ty - yy) * 0.12;
      el.style.setProperty("--x", `${(x * 100).toFixed(2)}%`);
      el.style.setProperty("--y", `${(yy * 100).toFixed(2)}%`);
    }
    return () => (cancelAnimationFrame(raf), io.disconnect(), el.removeEventListener("pointermove", move));
  }, []);

  return (
    <div>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Whose eyes">
        {(["chain", "agent"] as Lens[]).map((l) => (
          <button key={l} type="button" aria-pressed={lens === l} onClick={() => setLens(l)} className="lp-lens">
            {l === "chain" ? "The chain" : "Inside the enclave"}
          </button>
        ))}
      </div>
      <div ref={box} className="lp-book mt-5">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] border-collapse font-mono text-[0.8rem]">
            <thead>
              <tr className="text-left text-[0.65rem] uppercase tracking-[0.14em] text-faint">
                <th className="pb-3 pr-3 font-medium">Order</th>
                <th className="pb-3 pr-3 font-medium">Amount</th>
                <th className="pb-3 pr-3 font-medium">Commitment</th>
                <th className="pb-3 font-medium">Trigger</th>
              </tr>
            </thead>
            <tbody>
              {orders.isPending && (
                <tr>
                  <td colSpan={4} className="border-t border-line/70 py-4 text-faint">
                    Reading the escrow
                  </td>
                </tr>
              )}
              {orders.error && (
                <tr>
                  <td colSpan={4} className="border-t border-line/70 py-4 text-warn">
                    The escrow read failed. The app page retries it.
                  </td>
                </tr>
              )}
              {rows.map((o) => {
                const r = revealed(o);
                return (
                  <tr key={o.id.toString()} className="text-[#c9cfca]">
                    <td className="whitespace-nowrap border-t border-line/70 py-4 pr-3 text-faint">#{o.id.toString()}</td>
                    <td className="whitespace-nowrap border-t border-line/70 py-4 pr-3">{formatUnits(o.amount, TOKEN_DECIMALS)} TSLA</td>
                    <td className="whitespace-nowrap border-t border-line/70 py-4 pr-3">
                      {shortHex(o.commitments[0], 6, 4)}
                      {o.commitments.length === 2 ? " +1" : ""}
                    </td>
                    <td className="whitespace-nowrap border-t border-line/70 py-4">
                      {r ? (
                        <span className="text-amber">{r}</span>
                      ) : o.status === STATUS_CANCELLED ? (
                        <span className="text-faint">cancelled, never published</span>
                      ) : lens === "chain" ? (
                        <i className="sealed" aria-label="sealed" />
                      ) : (
                        <span className="text-mist">decrypted only in the enclave</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="lp-book-glow" aria-hidden="true" />
        <div className="lp-book-fog" aria-hidden="true" />
      </div>
      <p className="mt-4 min-h-[4.5rem] text-sm text-muted">{LENS_NOTE[lens]}</p>
    </div>
  );
}

// Order 1 on escrow v2, filled by the TEE agent on 2026-11-28. Every value here is public now,
// because the fill revealed the trigger.
const FILL_TX = "0x91405ec50385503458b4281a17a909cc641f4012748ab32d39bc54a3f0e6ceff";
const PLAIN = [
  { k: "Type", v: "Trailing stop" },
  { k: "Trigger", v: "5% below the peak" },
  { k: "Slippage", v: "1% max" },
];
// The five steps follow the docs page, "How an order works".
const STEPS = [
  { tag: "Your browser", title: "Sealed before it leaves", body: "Your browser fetches the order key from the NEAR agent contract and encrypts the trigger to it with a random salt." },
  { tag: "Robinhood Chain", title: "Tokens wait in escrow", body: "Your wallet moves the tokens into the escrow with a commitment: a hash of the trigger, the salt and the order's public fields." },
  { tag: "NEAR TEE", title: "Watched inside an enclave", body: "The NEAR MPC network hands the key only to an agent with a valid TEE attestation. It decrypts the trigger and watches the Chainlink price." },
  { tag: "NEAR MPC", title: "Signed when it triggers", body: "When the trigger is met, the agent asks NEAR Chain Signatures to sign the fill." },
  { tag: "Robinhood Chain", title: "Checked again before it sells", body: "The escrow checks the commitment, a fresh price, the trigger, the slippage floor and the pool. If any check fails, nothing moves." },
];
const CAPS = ["in your browser", "in escrow", "inside the enclave", "signed", "filled"];
const CHECKS = ["Commitment", "Fresh price", "Trigger", "Slippage floor", "Pool vs feed"];
const HEX = "0123456789abcdef";
const cipher = () => "0x" + Array.from({ length: 22 }, () => HEX[(Math.random() * 16) | 0]).join("");

/** One real order through the five checks, pinned while the page scrolls. */
export function PinnedFill() {
  const sec = useRef<HTMLElement>(null);
  const [step, setStep] = useState(0);
  const [sealed, setSealed] = useState(false);
  const [values, setValues] = useState(PLAIN.map((p) => p.v));

  useEffect(() => {
    let raf = 0;
    let lastY = -1;
    function tick() {
      raf = requestAnimationFrame(tick);
      const y = window.scrollY;
      if (y === lastY || !sec.current) return;
      lastY = y;
      const r = sec.current.getBoundingClientRect();
      const p = clamp(-r.top / (r.height - window.innerHeight));
      const s = Math.min(4, Math.floor(p * 5));
      setStep((v) => (v === s ? v : s));
      setSealed((v) => {
        const want = s === 0 && (p * 5) % 1 > 0.45;
        return v === want ? v : want;
      });
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // The card's fields scramble into ciphertext once the order is sealed, and read again later.
  useEffect(() => {
    if (!sealed) {
      setValues(PLAIN.map((p) => p.v));
      return;
    }
    const targets = PLAIN.map(cipher);
    let i = 0;
    const id = window.setInterval(() => {
      i++;
      setValues(targets.map((tg) => tg.split("").map((ch, j) => (j < i * 2 ? ch : HEX[(Math.random() * 16) | 0])).join("")));
      if (i > 12) window.clearInterval(id);
    }, 45);
    return () => window.clearInterval(id);
  }, [sealed]);

  const cap = step === 0 && sealed ? "encrypted in your browser" : CAPS[step];
  return (
    <section ref={sec} data-ch="Five checks" className="lp-pin">
      <div className="lp-pin-sticky">
        <div className="min-w-0">
          <div className="eyebrow">02 · How an order fills</div>
          <h2 className="mt-4 font-display text-[clamp(2.1rem,4.2vw,3.7rem)] leading-[0.98] tracking-[-0.025em]">
            Five checks between your stop <em className="mist-em">and the sale.</em>
          </h2>
          <ol className="lp-steps mt-8">
            {STEPS.map((s, i) => (
              <li key={s.title} className={i === step ? "on" : ""}>
                <span className="lp-n">{i + 1}</span>
                <div>
                  <div className="eyebrow !text-[0.64rem] !text-amber/80">{s.tag}</div>
                  <h3 className="mt-1 text-[1.05rem] font-medium tracking-tight">{s.title}</h3>
                  <p className="text-sm text-muted">{s.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
        <div className="lp-stage" data-step={step}>
          <div className="lp-enclave">
            <span>Intel TDX enclave · measurements approved on NEAR</span>
          </div>
          <div className="lp-horizon">
            <span>public · the escrow on Robinhood Chain</span>
          </div>
          <div className="lp-card">
            <div className="mb-2.5 flex justify-between font-mono text-[0.65rem] uppercase tracking-[0.12em] text-faint">
              <span>Order #1 · {cap}</span>
              <span>real order</span>
            </div>
            <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] text-sm">
              {PLAIN.map((p, i) => (
                <div key={p.k} className="contents">
                  <dt className="border-t border-line/70 py-2 text-muted">{p.k}</dt>
                  <dd className="truncate border-t border-line/70 py-2 font-mono text-[0.8rem]">{values[i]}</dd>
                </div>
              ))}
              <dt className="border-t border-line/70 py-2 text-muted">Amount</dt>
              <dd className="border-t border-line/70 py-2 font-mono text-[0.8rem]">1 TSLA</dd>
            </dl>
          </div>
          <div className="lp-commit">
            order #1 · 1 TSLA · 0x4c01a765…bfda79492 <i className="sealed ml-2" />
          </div>
          <div className="lp-sig">
            <svg viewBox="0 0 600 40" preserveAspectRatio="none" aria-hidden="true">
              <path d="M2 30 C60 4 90 38 140 18 S220 6 260 26 S340 36 380 14 S470 4 520 24 S580 30 598 12" />
            </svg>
            <span>signed through NEAR Chain Signatures for the escrow on Robinhood Chain</span>
          </div>
          <ul className="lp-checks">
            {CHECKS.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="lp-sold">
            <div className="font-display text-[clamp(2.4rem,4.6vw,4.2rem)] leading-none text-amber [text-shadow:0_0_40px_rgb(232_176_75/0.35)]">381.87 USDG</div>
            <p className="mt-2.5 font-mono text-xs text-muted">
              peak $410 · floor 381.15 · filled by the attested agent
              {/* FILL_TX is a testnet fill, so a mainnet build does not link it to the mainnet explorer. */}
              {!network.mainnet && (
                <>
                  {" · "}
                  <a href={explorerTx(FILL_TX)} target="_blank" rel="noreferrer" className="underline decoration-line-strong underline-offset-4 hover:text-ink">
                    see the fill
                  </a>
                </>
              )}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

/** The line lights up word by word as it scrolls through the screen. */
export function LitQuote({ plain, hot }: { plain: string; hot: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const words = [...plain.split(" ").map((w) => ({ w, hot: false })), ...hot.split(" ").map((w) => ({ w, hot: true }))];
  const [lit, setLit] = useState(0);
  useEffect(() => {
    if (reduced()) {
      setLit(words.length);
      return;
    }
    let raf = 0;
    function tick() {
      raf = requestAnimationFrame(tick);
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const k = clamp((window.innerHeight * 0.8 - r.top) / (r.height + window.innerHeight * 0.3));
      const n = Math.round(k * words.length);
      setLit((v) => (v === n ? v : n));
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [words.length]);
  return (
    <p ref={ref} className="font-display text-[clamp(2.4rem,6vw,5.8rem)] leading-[1.02] tracking-[-0.03em]">
      {words.map((x, i) => (
        <span key={i} className={`transition-colors duration-300 ${i < lit ? (x.hot ? "text-warn" : "text-ink") : "text-mist/15"}`}>
          {x.w}{" "}
        </span>
      ))}
    </p>
  );
}
