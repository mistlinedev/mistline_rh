"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { deployment, network } from "@/lib/deployment";
import { readMarket } from "@/lib/escrow";
import { getAgents } from "@/lib/near";
import { agentOnline } from "@/lib/status";
import { formatPrice } from "@/lib/units";
import { useDocked } from "@/lib/use-docked";

import { ConnectButton, Mark } from "./chrome";
import { scrollToElement } from "./smooth-scroll";

interface Chapter {
  label: string;
  el: HTMLElement;
}

const svg = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

const PAGES = [
  {
    href: "/app/",
    label: "Place an order",
    icon: (
      <svg {...svg}>
        <circle cx="12" cy="12" r="7" />
        <path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4" />
      </svg>
    ),
  },
  {
    href: "/verify/",
    label: "Verify the agent",
    icon: (
      <svg {...svg}>
        <path d="M12 3l7 3v5.5c0 4.3-2.9 7.6-7 9.5-4.1-1.9-7-5.2-7-9.5V6z" />
        <path d="M9 12l2.2 2.2L15.5 10" />
      </svg>
    ),
  },
  {
    href: "/docs/",
    label: "How it works",
    icon: (
      <svg {...svg}>
        <path d="M6 3.5h8.5l4 4v13H6z" />
        <path d="M14.5 3.5v4h4M9 12h6.5M9 15.5h6.5" />
      </svg>
    ),
  },
];

const pad = (i: number) => String(i).padStart(2, "0");
const clamp = (v: number) => Math.max(0, Math.min(1, v));

/**
 * The depth gauge on the left edge, from 1024 px. Once the page scrolls the header hides and its
 * nav and wallet button dock here. The gauge lists the page's chapters (every `[data-ch]` element
 * in main) at even steps and fills between them as the page scrolls. Hover or focus opens the rail
 * into a sidebar with labels. Below 1024 px it becomes a thin progress line under the header.
 */
export function Rail() {
  const path = usePathname();
  // The landing docks only the app link, without the other pages or the wallet button.
  const home = path === "/";
  const docked = useDocked();
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [active, setActive] = useState(0);
  const gauge = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const list = useRef<Chapter[]>([]);
  const dirty = useRef(true);

  useEffect(() => {
    let timer = 0;
    function collect() {
      const found = [...document.querySelectorAll<HTMLElement>("main [data-ch]")].map((el) => ({ label: el.dataset.ch ?? "", el }));
      list.current = found;
      dirty.current = true;
      setChapters(found);
    }
    const later = () => (window.clearTimeout(timer), (timer = window.setTimeout(collect, 200)));
    later();
    const mo = new MutationObserver(later);
    const main = document.querySelector("main");
    if (main) mo.observe(main, { childList: true, subtree: true });
    window.addEventListener("resize", later);
    return () => (window.clearTimeout(timer), mo.disconnect(), window.removeEventListener("resize", later));
  }, [path]);

  useEffect(() => {
    let raf = 0;
    let lastY = -1;
    function tick() {
      raf = requestAnimationFrame(tick);
      const y = window.scrollY;
      if (y === lastY && !dirty.current) return;
      lastY = y;
      dirty.current = false;
      const vh = window.innerHeight;
      const max = document.documentElement.scrollHeight - vh;
      if (bar.current) bar.current.style.transform = `scaleX(${max > 0 ? clamp(y / max) : 0})`;
      const cs = list.current;
      if (!cs.length) return;
      // Progress counts chapters: 2.4 means the third has passed mid-screen and the fourth is 40% of the way there.
      const tops = cs.map((c) => c.el.getBoundingClientRect().top - vh * 0.5);
      // A first chapter that starts above mid-screen counts from the top of the page, so the fill starts empty.
      tops[0] = Math.max(tops[0], -y);
      let p = 0;
      if (max > 0 && y >= max - 2) p = cs.length - 1;
      else
        for (let i = 0; i < tops.length && tops[i] <= 0; i++) {
          p = i + 1 < tops.length ? i + clamp(-tops[i] / (tops[i + 1] - tops[i])) : i;
        }
      gauge.current?.style.setProperty("--p", p.toFixed(4));
      const cur = Math.min(cs.length - 1, Math.floor(p + 1e-6));
      setActive((a) => (a === cur ? a : cur));
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const gaps = Math.max(1, chapters.length - 1);
  return (
    <>
      <aside className="rail" data-docked={docked} aria-label="Mistline">
        <Link href="/" className="rail-mark" aria-label="Mistline home">
          <Mark size={30} />
          <span>Mistline</span>
        </Link>
        {!home && (
          <nav className="rail-dock mt-7" aria-label="Pages">
            {PAGES.map((pg) => (
              <Link key={pg.href} href={pg.href} className="rail-item" aria-current={path?.startsWith(pg.href.slice(0, -1)) ? "page" : undefined}>
                {pg.icon}
                <span>{pg.label}</span>
              </Link>
            ))}
          </nav>
        )}
        <div ref={gauge} className="rail-gauge" style={{ ["--n" as string]: gaps } as React.CSSProperties}>
          {chapters.length > 1 && (
            <>
              <div className="rail-ticks" />
              <div className="rail-track" />
              <div className="rail-fill" />
            </>
          )}
          {chapters.map((c, i) => (
            <button
              key={`${path}-${i}`}
              type="button"
              className="rail-chap"
              style={{ ["--i" as string]: i } as React.CSSProperties}
              aria-current={i === active}
              title={c.label}
              onClick={() => scrollToElement(c.el)}
            >
              <b>{pad(i)}</b>
              <span>{c.label}</span>
            </button>
          ))}
        </div>
        {home ? (
          // The landing header is empty, so the app link sits at the foot of the rail from the first frame.
          <nav className="rail-dock is-always" aria-label="Pages">
            <Link href="/app/" className="rail-item">
              {PAGES[0].icon}
              <span>App</span>
            </Link>
          </nav>
        ) : (
          <div className="rail-dock">
            <ConnectButton variant="rail" />
          </div>
        )}
        <RailStatus />
      </aside>
      <div ref={bar} aria-hidden="true" className="fixed inset-x-0 top-14 z-30 h-px origin-left scale-x-0 bg-gradient-to-r from-mist/60 to-amber lg:hidden" />
    </>
  );
}

/** The feed price and the agent state, from the same queries the pages use. */
function RailStatus() {
  const m = deployment.markets[0];
  const market = useQuery({ queryKey: ["market", m.token], queryFn: () => readMarket(m), refetchInterval: 30_000 });
  const agents = useQuery({ queryKey: ["near", "agents"], queryFn: getAgents, refetchInterval: 60_000 });
  const up = agentOnline(agents.data, Date.now()) === true;
  const agent = agents.data ? (up ? "agent online" : "agent offline") : "agent …";
  return (
    <div className="rail-foot" title={`${network.chainName} · ${agent}`}>
      <span className={`rail-dot ${agents.data && up ? "is-up" : ""}`} />
      <span className="rail-foot-text">
        {m.symbol} {market.data ? `$${formatPrice(market.data.feedPrice)}` : "…"} · {agent}
        <br />
        {network.chainName}
      </span>
    </div>
  );
}
