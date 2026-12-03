import type { Metadata } from "next";
import Link from "next/link";
import { deployment } from "@/lib/deployment";
import { LEGAL_UPDATED, networkLine } from "@/lib/legal";

export const metadata: Metadata = { title: "Terms · Mistline" };

const SECTIONS = [
  { id: "what", title: "What Mistline is" },
  { id: "eligibility", title: "Who may use it" },
  { id: "fills", title: "No promise of a fill" },
  { id: "risks", title: "Risks you take" },
  { id: "control", title: "What the operator controls" },
  { id: "fees", title: "Fees" },
  { id: "copilot", title: "The copilot" },
  { id: "yours", title: "Your part" },
  { id: "warranty", title: "No warranty, limited liability" },
  { id: "changes", title: "Changes and contact" },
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

export default function TermsPage() {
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
          Terms of <em>use</em>
        </h1>
        <p className="text-sm text-faint">Last updated {LEGAL_UPDATED}.</p>
        <p>
          These terms cover this website, its order app and the Mistline smart contracts it talks to. By using them you accept these terms. If you do not accept them, do not use the site. {networkLine(deployment.chainId)}
        </p>

        <H id="what" n={1}>
          What Mistline is
        </H>
        <p>
          Mistline is non-custodial software. Your wallet signs every order. Your tokens sit in an escrow contract under the rules written in that contract, and you can cancel an open order at any time to get them back. Nobody can move them anywhere except to you, or through a fill that the escrow checks against your order. Fills are requested by an agent that runs inside an attested enclave, as described in{" "}
          <Link href="/docs/" className={link}>
            How it works
          </Link>{" "}
          and checked on{" "}
          <Link href="/verify/" className={link}>
            Verify
          </Link>
          .
        </p>
        <p>Mistline is not a broker, an exchange, an adviser or a bank. Nothing on this site is investment, legal or tax advice.</p>

        <H id="eligibility" n={2}>
          Who may use it
        </H>
        <p>
          Stock Tokens are not offered to US persons by their issuer. You may not use Mistline if you are a US person, if you are a person or in a place under sanctions, or if using it breaks a law that applies to you. You must be of legal age where you live. You are responsible for checking that you may hold and trade Stock Tokens.
        </p>

        <H id="fills" n={3}>
          No promise of a fill
        </H>
        <p>
          An order fills only when the agent is online, the Chainlink price feed is fresh, your trigger is met and the pool price sits within your slippage limit. Stock feeds stop outside market hours, so the price can move a long way before the next update and a stop can fill well past its trigger or not at all. A fill can also fail when the agent is offline, a network is congested or the pool is out of band. Read{" "}
          <Link href="/docs/#timing" className={link}>
            Order timing
          </Link>{" "}
          before you place an order. Mistline does not promise that any order fills, or fills at any price.
        </p>

        <H id="risks" n={4}>
          Risks you take
        </H>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            Smart contracts can have bugs. No professional audit has been completed yet, see{" "}
            <Link href="/docs/#audit" className={link}>
              Audit status
            </Link>
            .
          </li>
          <li>Mistline depends on Robinhood Chain, Chainlink, Uniswap, NEAR, the NEAR MPC network, Phala Cloud and the enclave hardware. A failure or change at any of them can delay or block fills.</li>
          <li>Stock Tokens are issued by a third party. The issuer may freeze tokens, apply corporate actions or change its terms. Mistline cannot override any of that.</li>
          <li>Your trigger stays private until a fill. At the fill it becomes public on chain, like the trade itself.</li>
          <li>Blockchain transactions are final. A wrong amount or a wrong address cannot be reversed.</li>
        </ul>

        <H id="control" n={5}>
          What the operator controls
        </H>
        <p>
          The escrow has one owner key. At once, the owner can pause the escrow or disable one market, which stops new orders and fills there, and can change the order caps. Changing an existing market&apos;s price feed or pool, or the agent, waits for the delay shown on{" "}
          <Link href="/verify/" className={link}>
            Verify
          </Link>
          , so you have time to cancel first. Pausing or disabling never blocks cancelling. The operator may also stop running the agent, in which case open orders wait until you cancel them.
        </p>

        <H id="fees" n={6}>
          Fees
        </H>
        <p>Mistline charges no fee. The escrow has no fee field, so orders on it cannot be charged one. The operator pays the gas for executions. Pool swap fees and the gas of your own transactions still apply.</p>

        <H id="copilot" n={7}>
          The copilot
        </H>
        <p>The copilot is an AI model. Its answers can be wrong or out of date, and it can only suggest an order that you then review and sign yourself. Do not rely on it as advice.</p>

        <H id="yours" n={8}>
          Your part
        </H>
        <p>You keep your wallet and its keys safe, you check every transaction before you sign it, and you handle any taxes and reports that apply to you.</p>

        <H id="warranty" n={9}>
          No warranty, limited liability
        </H>
        <p>
          The site, the app and the contracts are provided as is and as available, without any warranty. To the fullest extent the law allows, the people who build and run Mistline are not liable for any loss, including lost profits, missed or late fills, fills at a worse price, or losses caused by bugs, third parties or network failures.
        </p>

        <H id="changes" n={10}>
          Changes and contact
        </H>
        <p>
          These terms can change. The date at the top shows the latest version, and using the site after a change means you accept it. Questions go to{" "}
          <a href="https://x.com/mistlinefi" target="_blank" rel="noreferrer" className={link}>
            @mistlinefi on X
          </a>
          . See also the{" "}
          <Link href="/privacy/" className={link}>
            Privacy notice
          </Link>
          .
        </p>
      </article>
    </div>
  );
}
