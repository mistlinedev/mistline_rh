import Link from "next/link";

import { LanternBook, LitQuote, Marquee, Emerge, PinnedFill } from "@/components/landing/parts";
import { MistScene } from "@/components/landing/mist-scene";
import { LiveStatus } from "@/components/live-status";
import { network } from "@/lib/deployment";
import { TSLA_CLOSES } from "@/lib/tsla-closes";

import "./landing.css";

const word = (i: number) => ({ ["--i" as string]: i }) as React.CSSProperties;

export default function Landing() {
  return (
    <>
      <MistScene />
      <Emerge />

      <div className="relative z-[1]">
        {/* 00: the surface. The headline sits low, the chart runs above it in the backdrop. */}
        <section data-ch="The surface" className="relative -mt-14 flex min-h-[100svh] flex-col justify-end px-4 pb-20 sm:px-8 lg:px-14">
          <p className="eyebrow absolute right-6 top-20 hidden text-right !text-[0.62rem] leading-relaxed md:block">
            Real TSLA daily closes · {TSLA_CLOSES.from} to {TSLA_CLOSES.to}
            <br />
            both stops illustrative
          </p>
          <div className="grid items-end gap-8 lg:grid-cols-[minmax(0,1fr)_21rem] lg:gap-12">
            <div>
              <div className="lp-late mb-5 lg:hidden">
                <LiveStatus />
              </div>
              <h1 aria-label="Your exits, in the mist." className="font-display text-[clamp(3.4rem,min(10vw,17svh),10rem)] leading-[0.86] tracking-[-0.035em]">
                <span className="lp-word" style={word(0)}>
                  Your
                </span>{" "}
                <span className="lp-word" style={word(1)}>
                  exits,
                </span>
                <br />
                <em className="mist-em">
                  <span className="lp-word" style={word(2)}>
                    in
                  </span>{" "}
                  <span className="lp-word" style={word(3)}>
                    the
                  </span>{" "}
                  <span className="lp-word" style={word(4)}>
                    mist.
                  </span>
                </em>
              </h1>
            </div>
            <div className="lp-late pb-3">
              <p className="text-[1.05rem] text-[#b9c0bb]">
                A public stop-loss is a target. Mistline seals your exits on Robinhood Chain stocks inside a NEAR TEE, so nobody sees the level until the moment it fills.
              </p>
              <div className="mt-6 flex flex-wrap gap-2.5">
                <Link href="/app/" className="btn-primary inline-flex h-12 items-center rounded-full px-6 font-medium">
                  {network.mainnet ? "Place an order" : "Place a test order"}
                </Link>
                <Link href="#who-sees" className="btn-ghost inline-flex h-12 items-center rounded-full px-6 font-medium">
                  Look closer
                </Link>
              </div>
            </div>
          </div>
          <Marquee />
        </section>

        {/* 01: the escrow under fog, read with a lantern. */}
        <section id="who-sees" data-ch="Who sees what" className="grid scroll-mt-16 grid-cols-[minmax(0,1fr)] items-center gap-10 px-4 py-[18vh] sm:px-8 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:gap-16 lg:px-14">
          <div>
            <div className="eyebrow">01 · Who sees what</div>
            <h2 data-emerge className="mt-4 font-display text-[clamp(2.6rem,5.6vw,5.2rem)] leading-[0.95] tracking-[-0.03em]">
              Nobody sees your stop. <em className="italic text-amber">Until it fills.</em>
            </h2>
            <p data-emerge className="mt-6 max-w-md text-muted">
              Shine a light over the escrow and pick whose eyes you borrow. These are its newest orders, read live from {network.chainName}.
            </p>
          </div>
          <div data-emerge>
            <LanternBook />
          </div>
        </section>

        {/* 02: one real order through the five checks, pinned while the page scrolls. */}
        <div className="px-4 sm:px-8 lg:px-14">
          <PinnedFill />
        </div>

        {/* 03: why it matters. */}
        <section data-ch="Why hide it" className="grid min-h-[110vh] grid-cols-[minmax(0,1fr)] content-center px-4 sm:px-8 lg:px-14">
          <div className="eyebrow mb-7">03 · Why hide the trigger</div>
          <div className="max-w-[16ch]">
            <LitQuote plain="A visible stop-loss tells everyone" hot="where forced selling starts." />
          </div>
          <p data-emerge className="mt-10 max-w-xl text-muted">
            On a thin pool, pushing the price to a known stop and buying back cheaper is a trade. A sealed trigger leaves nothing to aim at, and the escrow still refuses any fill that does not match what
            you committed to.{" "}
            <Link href="/docs/" className="text-ink underline decoration-line-strong underline-offset-4 hover:decoration-amber">
              Read how it works
            </Link>
          </p>
        </section>

        {/* 04: the mist lifts. The backdrop thins and the amber horizon fills out as this comes in. */}
        <section data-ch="Try it" className="grid min-h-[100svh] grid-cols-[minmax(0,1fr)] content-center justify-items-start px-4 pb-16 sm:px-8 lg:px-14">
          <div className="eyebrow">04 · Try it</div>
          <h2 data-emerge className="mt-5 font-display text-[clamp(3rem,8vw,7.5rem)] leading-[0.9] tracking-[-0.035em]">
            The mist <em className="mist-em">lifts</em>
            <br />
            only at the fill.
          </h2>
          <p data-emerge className="mt-6 max-w-md text-muted">
            {network.mainnet
              ? `${network.chainName} Stock Tokens, and a private copilot that drafts the order for you.`
              : `${network.chainName}, test TSLA from the faucet, and a private copilot that drafts the order for you.`}
          </p>
          <div className="mt-8 flex flex-wrap gap-2.5">
            <Link href="/app/" className="btn-primary inline-flex h-12 items-center rounded-full px-6 font-medium">
              {network.mainnet ? "Place an order" : "Place a test order"}
            </Link>
            <Link href="/verify/" className="btn-ghost inline-flex h-12 items-center rounded-full px-6 font-medium">
              Verify the agent
            </Link>
          </div>
        </section>
      </div>
    </>
  );
}
