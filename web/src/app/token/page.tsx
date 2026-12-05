import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "$MSLN token · Mistline" };

const CA = "0x0049b60bcbc9a085bc0c1cbc6feb81e4a7cb914f";
const EXPLORER = "https://robinhoodchain.blockscout.com";
const BURN_TX = "0xfca1395651be46c3cd6d128558a6009b6275f38f06d7352b0076e5b568e921d9";

const SECTIONS = [
  { id: "contract", title: "Contract" },
  { id: "supply", title: "Supply and liquidity" },
  { id: "team", title: "Team allocation" },
  { id: "tax", title: "Trade tax" },
  { id: "fees", title: "Where fees go" },
  { id: "utility", title: "Utility" },
  { id: "not", title: "What it is not" },
];

function H({ id, n, children }: { id: string; n: number; children: React.ReactNode }) {
  return (
    <h2 id={id} className="scroll-mt-24 pt-10 font-display text-[1.6rem] leading-tight tracking-tight text-ink">
      <span className="num mr-2 text-sm text-faint">{String(n).padStart(2, "0")}</span>
      {children}
    </h2>
  );
}

const link = "text-ink underline decoration-line-strong underline-offset-4 hover:decoration-amber";

export default function TokenPage() {
  return (
    <div className="shell grid gap-10 pt-10 lg:grid-cols-[12rem_minmax(0,46rem)]">
      <nav className="hidden lg:block">
        <ul className="sticky top-24 space-y-2 text-sm text-muted">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a href={`#${s.id}`} className="hover:text-ink">
                {s.title}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <article className="space-y-4 leading-relaxed text-muted [&_strong]:text-ink">
        <h1 className="page-title">
          $MSLN <em>tokenomics</em>
        </h1>
        <p>The token of Mistline, launched on Pons on Robinhood Chain.</p>

        <H id="contract" n={1}>
          Contract
        </H>
        <p className="break-all font-mono text-sm text-ink">{CA}</p>
        <p>
          <a href={`${EXPLORER}/token/${CA}`} target="_blank" rel="noreferrer" className={link}>
            View on Blockscout
          </a>
          . Other tokens use the Mistline name. Only this contract is ours.
        </p>

        <H id="supply" n={2}>
          Supply and liquidity
        </H>
        <p>
          <strong>1,000,000,000 $MSLN.</strong> All of it went into a locked Uniswap v4 pool at launch on Pons. Nobody can pull the liquidity, including us.
        </p>

        <H id="team" n={3}>
          Team allocation
        </H>
        <p>
          None minted. We bought <strong>2%</strong> in the launch transaction at the same opening price as everyone. Half of it, <strong>1% of supply</strong>, is already burned. We hold the other 1% in the public wallet that sent the burn.
        </p>
        <p>
          <a href={`${EXPLORER}/tx/${BURN_TX}`} target="_blank" rel="noreferrer" className={link}>
            Burn transaction: 10,000,000 $MSLN to the dead address
          </a>
        </p>

        <H id="tax" n={4}>
          Trade tax
        </H>
        <p>
          <strong>2%</strong> on buys and sells, on top of the 1% Pons fee.
        </p>

        <H id="fees" n={5}>
          Where fees go
        </H>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong>25% buyback and burn.</strong> At the end of every month we buy $MSLN from the pool, send it to the dead address and post the transaction.
          </li>
          <li>
            <strong>75% operations.</strong> The TEE agent and its gas on Robinhood Chain and NEAR, and a professional audit of the escrow, which is what lets us raise the trading caps.
          </li>
        </ul>

        <H id="utility" n={6}>
          Utility
        </H>
        <p>
          <strong>Today, $MSLN powers the build.</strong> The trade tax pays for the agent, its gas and the escrow audit, and funds the monthly buyback and burn.
        </p>
        <p>
          <strong>Next, holder utility tied to the product:</strong>
        </p>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong>Market voting.</strong> Holders vote on which stocks Mistline lists next.
          </li>
          <li>
            <strong>Early access.</strong> Holders try new features and markets before everyone else.
          </li>
        </ul>
        <p>Neither is live yet. Each one ships on this page before we talk it up.</p>

        <H id="not" n={7}>
          What it is not
        </H>
        <p>
          $MSLN is not a share of Mistline, its escrow or user funds. Mistline charges no fee on orders, so there is no protocol revenue behind it. Holding it gives no claim on revenue and no rights over orders, user funds or the agent. See the{" "}
          <Link href="/terms/" className={link}>
            Terms
          </Link>
          .
        </p>
      </article>
    </div>
  );
}
