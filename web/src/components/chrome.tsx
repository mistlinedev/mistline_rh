"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useAccount, useConnect, useConnectors, useDisconnect, useSwitchChain } from "wagmi";

import { chain } from "@/lib/chain";
import { network } from "@/lib/deployment";
import { shortHex } from "@/lib/units";
import { useDocked } from "@/lib/use-docked";

const NAV = [
  { href: "/app/", label: "App" },
  { href: "/verify/", label: "Verify" },
  { href: "/docs/", label: "Docs" },
];

export function Mark({ size = 22 }: { size?: number }) {
  // The stopped m: a drawn m whose last leg stops short and ends in the amber stop dot.
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect x="1.5" y="1.5" width="61" height="61" rx="16" fill="#181c1a" stroke="#323a36" strokeWidth="2.5" />
      <g transform="translate(32 32) scale(0.78) translate(-32 -36)">
        <path
          d="M13 51 V30.5 C13 26 16.4 23 21.75 23 C27.1 23 30.5 26 30.5 30.5 V51 M30.5 30.5 C30.5 26 33.9 23 39.25 23 C44.6 23 48 26 48 30.5 V38.5"
          fill="none"
          stroke="#e9ece8"
          strokeWidth="6.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="48" cy="48.5" r="4.4" fill="#e8b04b" />
      </g>
    </svg>
  );
}

export function Header() {
  const path = usePathname();
  // On the landing the header floats clear over the lake until the page scrolls.
  const home = path === "/";
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 24);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  // From 1024 px the header hides once the page scrolls, and its nav and wallet dock in the rail.
  const docked = useDocked();
  const clear = home && !scrolled;
  return (
    <header
      className={`bar sticky top-0 z-20 border-b ${clear ? "border-transparent bg-transparent" : "border-line/70 bg-bg/70 backdrop-blur-md"} ${docked ? "is-docked" : ""}`}
    >
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center gap-2 px-4 sm:gap-4 sm:px-6">
        {/* Below 420 px the mark alone links home, so the nav and the wallet button fit on one line. From 1024 px the rail carries the mark. */}
        <Link href="/" aria-label="Mistline" className="flex items-center gap-2 font-semibold tracking-tight lg:hidden">
          <Mark />
          <span className="hidden min-[420px]:inline">Mistline</span>
        </Link>
        {/* The landing header stays empty over the lake: the rail and the hero buttons lead into the app. */}
        {!home && <span className="hidden rounded-full border border-line px-2 py-0.5 text-[0.7rem] text-muted sm:inline">{network.chainName}</span>}
        <nav className={`ml-auto items-center gap-1 text-sm ${home ? "hidden" : "flex"}`}>
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              aria-current={path?.startsWith(n.href.slice(0, -1)) ? "page" : undefined}
              className={`rounded-lg px-1.5 py-1.5 min-[360px]:px-2.5 ${path?.startsWith(n.href.slice(0, -1)) ? "text-ink underline decoration-mist/40 underline-offset-[6px]" : "text-muted hover:text-ink"}`}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        {!home && <ConnectButton />}
      </div>
    </header>
  );
}

function WalletIcon({ on }: { on?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 8V7a2 2 0 0 1 2-2H17v3" />
      <rect x="4" y="8" width="16" height="11" rx="2.5" />
      <circle cx="16" cy="13.5" r="1.4" fill={on ? "#6fd39b" : "currentColor"} stroke="none" />
    </svg>
  );
}

/** The wallet button. `rail` renders it as a rail row: an icon, with the label shown when the rail opens. */
export function ConnectButton({ variant = "bar" }: { variant?: "bar" | "rail" }) {
  const rail = variant === "rail";
  const { address, chainId, status } = useAccount();
  const connectors = useConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, isPending: switching } = useSwitchChain();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, []);

  const menu = rail ? "card absolute bottom-full left-[22px] mb-2 p-1.5 text-sm" : "card absolute right-0 top-11 p-1.5 text-sm";

  if (!mounted || status === "reconnecting")
    return rail ? (
      <span className="rail-item">
        <WalletIcon />
      </span>
    ) : (
      <span className="h-9 w-32 rounded-lg bg-raised" />
    );

  if (address && chainId !== chain.id) {
    if (rail)
      return (
        <button onClick={() => switchChain({ chainId: chain.id })} disabled={switching} className="rail-item is-cta">
          <WalletIcon />
          <span>{switching ? "Switching" : "Switch network"}</span>
        </button>
      );
    return (
      <button onClick={() => switchChain({ chainId: chain.id })} disabled={switching} className="btn-primary h-9 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium">
        {switching ? "Switching" : (
          <>
            Switch<span className="hidden sm:inline"> network</span>
          </>
        )}
      </button>
    );
  }
  if (address) {
    return (
      <div ref={box} className="relative">
        {rail ? (
          <button onClick={() => setOpen(!open)} className="rail-item">
            <WalletIcon on />
            <span className="num text-xs">{shortHex(address, 4, 4)}</span>
          </button>
        ) : (
          <button onClick={() => setOpen(!open)} className="num h-9 shrink-0 whitespace-nowrap rounded-lg border border-line bg-surface px-3 text-xs hover:border-line-strong">
            {shortHex(address, 4, 4)}
          </button>
        )}
        {open && (
          <div className={`${menu} w-48`}>
            <button onClick={() => (disconnect(), setOpen(false))} className="w-full rounded-lg px-3 py-2 text-left text-muted hover:bg-raised hover:text-ink">
              Disconnect
            </button>
          </div>
        )}
      </div>
    );
  }
  // EIP-6963 wallets announce themselves, the generic injected entry covers the rest.
  const list = connectors.filter((c, i, all) => c.id !== "injected" || all.length === 1);
  return (
    <div ref={box} className="relative">
      {rail ? (
        <button onClick={() => setOpen(!open)} disabled={isPending} className="rail-item is-cta">
          <WalletIcon />
          <span>{isPending ? "Connecting" : "Connect wallet"}</span>
        </button>
      ) : (
        <button onClick={() => setOpen(!open)} disabled={isPending} className="btn-primary h-9 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium">
          {isPending ? "Connecting" : (
            <>
              Connect<span className="hidden sm:inline"> wallet</span>
            </>
          )}
        </button>
      )}
      {open && (
        <div className={`${menu} ${rail ? "w-56" : "w-64"}`}>
          {list.length === 0 && <p className="px-3 py-2 text-muted">No browser wallet found. Install one such as MetaMask or Rabby.</p>}
          {list.map((c) => (
            <button
              key={c.uid}
              onClick={() => (connect({ connector: c, chainId: chain.id }), setOpen(false))}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-raised"
            >
              {c.icon ? <img src={c.icon} alt="" className="h-5 w-5 rounded" /> : <span className="h-5 w-5 rounded bg-raised" />}
              {c.name}
            </button>
          ))}
          {error && <p className="px-3 py-2 text-xs text-warn">{error.message.split("\n")[0]}</p>}
        </div>
      )}
    </div>
  );
}

const FOOTER: { title: string; links: { href: string; label: string; external?: boolean }[] }[] = [
  {
    title: "Product",
    links: [
      { href: "/app/", label: "Place an order" },
      { href: "/verify/", label: "Verify the agent" },
      { href: "/docs/", label: "How it works" },
      { href: "/token/", label: "$MSLN token" },
    ],
  },
  {
    title: "Before you trade",
    links: [
      { href: "/docs/#timing", label: "Order timing" },
      { href: "/docs/#eligibility", label: "Eligibility" },
      { href: "/docs/#fees", label: "Fees" },
      { href: "/docs/#audit", label: "Audit status" },
      { href: "/terms/", label: "Terms" },
      { href: "/privacy/", label: "Privacy" },
    ],
  },
  { title: "Follow", links: [{ href: "https://x.com/mistlinefi", label: "X @mistlinefi", external: true }] },
];

export function Footer() {
  const path = usePathname();
  // The order page is a tool, not a page to read to the end, so it ends at the order list.
  if (/^\/app\/?$/.test(path ?? "")) return null;
  return (
    <footer className="relative z-[1] border-t border-line/70">
      <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-14 sm:px-6 md:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))]">
        <div>
          <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
            <Mark />
            Mistline
          </Link>
          <p className="mt-4 font-display text-2xl leading-tight">
            Your exits, <em className="mist-em">in the mist.</em>
          </p>
          <p className="mt-3 max-w-xs text-sm text-muted">{network.mainnet ? `Runs on ${network.chainName}.` : `Runs on ${network.chainName} with test tokens only.`}</p>
        </div>
        {FOOTER.map((col) => (
          <div key={col.title}>
            <div className="eyebrow">{col.title}</div>
            <ul className="mt-4 space-y-2.5 text-sm">
              {col.links.map((l) => (
                <li key={l.href}>
                  {l.external ? (
                    <a href={l.href} target="_blank" rel="noreferrer" className="text-muted hover:text-ink">
                      {l.label}
                    </a>
                  ) : (
                    <Link href={l.href} className="text-muted hover:text-ink">
                      {l.label}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </footer>
  );
}
