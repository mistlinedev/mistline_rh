import type { Metadata } from "next";
import Link from "next/link";
import { deployment } from "@/lib/deployment";
import { LEGAL_UPDATED, networkLine } from "@/lib/legal";

export const metadata: Metadata = { title: "Privacy · Mistline" };

const SECTIONS = [
  { id: "short", title: "In short" },
  { id: "chain", title: "On chain, in public" },
  { id: "stored", title: "What the operator stores" },
  { id: "limits", title: "Rate limits" },
  { id: "copilot", title: "The copilot" },
  { id: "browser", title: "In your browser" },
  { id: "providers", title: "Services involved" },
  { id: "rights", title: "Deletion and contact" },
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

export default function PrivacyPage() {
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
          Privacy <em>notice</em>
        </h1>
        <p className="text-sm text-faint">Last updated {LEGAL_UPDATED}.</p>
        <p>{networkLine(deployment.chainId)}</p>

        <H id="short" n={1}>
          In short
        </H>
        <p>
          Mistline has no accounts. It does not ask for your name, email or phone number, sets no cookies of its own, runs no analytics or ads, and does not sell data. What it keeps is listed below, and the one secret that matters, your trigger price, is stored only encrypted to a key held inside an attested enclave.
        </p>

        <H id="chain" n={2}>
          On chain, in public
        </H>
        <p>
          Every order is a transaction on Robinhood Chain, which anyone can read: your wallet address, the token, the amount, the expiry and a commitment (a hash that hides your trigger and your slippage limit). When an order fills, the fill transaction reveals those hidden fields and the price it filled at. Public chain data cannot be deleted by anyone.
        </p>

        <H id="stored" n={3}>
          What the operator stores
        </H>
        <p>
          For each order leg, a database row holds the <strong>sealed trigger</strong> (ciphertext only the attested agent can open), the commitment, the chain, the escrow address, your wallet address and the time it was uploaded. The operator cannot read the trigger. Rows whose commitment no order uses are removed by a cleanup job.
        </p>

        <H id="limits" n={4}>
          Rate limits
        </H>
        <p>
          To stop floods, the site counts uploads and copilot chats per network. It does this with a keyed hash of your IP network (your IPv4 address or IPv6 /64), made with a secret key that never leaves the site&apos;s server functions. The database stores only that hash with a counter, never the IP address, and drops counters older than about two days.
        </p>

        <H id="copilot" n={5}>
          The copilot
        </H>
        <p>
          Copilot chats are encrypted in your browser to a model running in an attested NEAR AI enclave. The site&apos;s proxy passes them on and sees only ciphertext, so the operator cannot read your chats. NEAR AI processes them under its own terms. The proxy counts chats per network as described above.
        </p>

        <H id="browser" n={6}>
          In your browser
        </H>
        <p>
          The order app keeps your triggers and their salts in this browser&apos;s local storage, per wallet, so you can see your own orders. They are never sent anywhere in the clear. It also remembers that you ticked the order notes and the Terms. Clearing site data removes your local view of the triggers, and your orders still fill or can be cancelled as before.
        </p>

        <H id="providers" n={7}>
          Services involved
        </H>
        <ul className="list-disc space-y-2 pl-5">
          <li>Cloudflare hosts the site and its server functions, and sees request data such as your IP address under its own policy.</li>
          <li>Supabase hosts the database described above.</li>
          <li>Phala Cloud runs the enclave the agent lives in. NEAR runs the agent contract and the MPC network that derives the order key.</li>
          <li>Your wallet and the Robinhood Chain RPC providers see the transactions and reads you make through them.</li>
          <li>Earnings dates on the order ticket are fetched by the site&apos;s server from a public market data source. Nothing about you is sent with that request.</li>
        </ul>

        <H id="rights" n={8}>
          Deletion and contact
        </H>
        <p>
          Since there are no accounts, the operator cannot tie a row to a person. If you want the sealed rows for your wallet address removed, ask through{" "}
          <a href="https://x.com/mistlinefi" target="_blank" rel="noreferrer" className={link}>
            @mistlinefi on X
          </a>
          . Removing the row of an open order means the agent can no longer read its trigger, so cancel the order first. This notice can change, and the date at the top shows the latest version. See also the{" "}
          <Link href="/terms/" className={link}>
            Terms
          </Link>
          .
        </p>
      </article>
    </div>
  );
}
