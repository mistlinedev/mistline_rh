"use client";

import { useQuery } from "@tanstack/react-query";
import { KIND_BUY_LIMIT, KIND_STOP_LOSS, KIND_TRAILING_STOP } from "@veilstop/shared";

import { deployment, explorerAddress, explorerTx, nearAccount, nearTx, network, type TeeMeasurements } from "@/lib/deployment";
import { readEscrowAgent, readMarket, readOrders, readOwnerChanges } from "@/lib/escrow";
import { changedFields, changeState, formatDelay, type MarketChangeInput } from "@/lib/owner-changes";
import { agentLabel, answered, STALE_TICK_MS } from "@/lib/liveness";
import { getAgents, getApprovedMeasurements, getContractInfo, getMeasurementHistory, getMpcCkdKey, getOrderKeyVersion, getOrderPublicKey, getSignatureBudget } from "@/lib/near";
import { pinnedMpcKey, reproduceCommands, rtmrsDiffer } from "@/lib/reproduce";
import { formatBps, formatPrice, formatUnits, formatUtc, shortHex } from "@/lib/units";
import { useAgentLiveness } from "@/lib/use-agent";

import { Dot, ErrorLine, ExtLink, Fact, Pill, SectionTitle, Skeleton } from "./ui";

// key-provider digests of Phala KMS clusters whose root key was checked against the KMS's own
// GetMeta endpoint (agent/scripts/deploy-tee.ts, KNOWN_KEY_PROVIDER_DIGESTS).
const KMS: Record<string, string> = {
  "1de9cfa982eab350c1c6719fed6f35f9be554d202c26d354e498b0b9e6ad2e6e1e02df3abfa85bd8113c9ea219c16deb": "Phala KMS phala-prod2",
  "83368b43a0fc6f824f5a9220592df85fd30e2d405ecbd253a5c6354af63e6c9b41aec557c38a38e348ab87f9ac8fc68c": "Phala KMS (shade-agent-cli default)",
};

/** Where a queued owner change stands by the browser's clock. The escrow decides by block time, which follows it closely. */
function QueuedState({ readyAt, gracePeriod, now }: { readyAt: bigint; gracePeriod: bigint; now: number }) {
  const state = changeState(readyAt, BigInt(Math.floor(now / 1000)), gracePeriod);
  if (state === "waiting") return <Pill tone="wait" wrap>Can apply after {formatUtc(readyAt)}</Pill>;
  if (state === "ready") return <Pill tone="warn" wrap>Ready, the owner can apply it until {formatUtc(readyAt + gracePeriod)}</Pill>;
  return <Pill tone="muted" wrap>Lapsed at {formatUtc(readyAt + gracePeriod)}, the owner would have to queue it again</Pill>;
}

const FIELD_LABELS: Record<keyof MarketChangeInput, string> = {
  feed: "Feed",
  pool: "Pool",
  maxSlippageBps: "Slippage limit",
  maxDeviationBps: "Pool band",
  maxStaleness: "Oldest feed price",
  checkOraclePaused: "Oracle pause check",
};

function fieldValue(key: keyof MarketChangeInput, input: MarketChangeInput) {
  const v = input[key];
  if (key === "feed" || key === "pool") return <ExtLink href={explorerAddress(v as string)}>{shortHex(v as string)}</ExtLink>;
  if (key === "maxStaleness") return formatDelay(BigInt(v as number));
  if (key === "checkOraclePaused") return v ? "on" : "off";
  return formatBps(v as number);
}

/** A queued market change next to the configuration in force, the fields that would change marked. */
function QueuedMarketDetail({ input, current }: { input: MarketChangeInput; current?: MarketChangeInput }) {
  const changed = new Set(current ? changedFields(current, input) : []);
  const keys = Object.keys(FIELD_LABELS) as Array<keyof MarketChangeInput>;
  return (
    <span className="block text-xs">
      {current && changed.size === 0 && <span className="block text-muted">Same configuration as now (it would enable a disabled market)</span>}
      {keys.map((k) => (
        <span key={k} className={`block ${changed.has(k) ? "text-warn" : "text-muted"}`}>
          {FIELD_LABELS[k]}: {current && changed.has(k) ? <>{fieldValue(k, current)} to </> : null}
          {fieldValue(k, input)}
          {changed.has(k) ? " (changes)" : ""}
        </span>
      ))}
    </span>
  );
}

const marketOf = (token: string) => deployment.markets.find((m) => m.token.toLowerCase() === token.toLowerCase());

async function hashAppCompose(): Promise<{ hash: string; image?: string; mpcKey?: string }> {
  const text = await (await fetch("/data/app-compose.json")).text();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const compose = JSON.parse(text).docker_compose_file as string;
  return { hash, image: /image:\s*(\S+)/.exec(compose)?.[1], mpcKey: pinnedMpcKey(compose) };
}

const same = (a: TeeMeasurements, b: TeeMeasurements) => JSON.stringify(a) === JSON.stringify(b);

export function VerifyView() {
  const info = useQuery({ queryKey: ["near", "info"], queryFn: getContractInfo });
  const orderKey = useQuery({ queryKey: ["near", "orderKey"], queryFn: getOrderPublicKey });
  const orderKeyVersion = useQuery({ queryKey: ["near", "orderKeyVersion"], queryFn: getOrderKeyVersion });
  const budget = useQuery({ queryKey: ["near", "budget"], queryFn: getSignatureBudget });
  const approved = useQuery({ queryKey: ["near", "approved"], queryFn: getApprovedMeasurements, refetchInterval: 60_000 });
  const agents = useQuery({ queryKey: ["near", "agents"], queryFn: getAgents, refetchInterval: 60_000 });
  const history = useQuery({ queryKey: ["near", "history"], queryFn: () => getMeasurementHistory() });
  const compose = useQuery({ queryKey: ["compose"], queryFn: hashAppCompose });
  const mpcKey = useQuery({ queryKey: ["near", "mpcCkdKey"], queryFn: getMpcCkdKey });
  const escrowAgent = useQuery({ queryKey: ["escrow", "agent"], queryFn: readEscrowAgent });
  const ownerChanges = useQuery({ queryKey: ["escrow", "ownerChanges"], queryFn: readOwnerChanges, refetchInterval: 60_000 });
  const orders = useQuery({ queryKey: ["orders"], queryFn: readOrders, refetchInterval: 60_000 });
  const market = useQuery({ queryKey: ["market", deployment.markets[0].token], queryFn: () => readMarket(deployment.markets[0]) });
  const { liveness, relay } = useAgentLiveness();
  const agentPill = agentLabel(liveness);
  const live = answered(relay.data);

  const current = approved.data?.[0];
  const reproduced = deployment.tee.reproduced;
  const reproducedDiffer = reproduced && current ? rtmrsDiffer(reproduced.rtmrs, current.rtmrs) : undefined;
  const fills = (orders.data ?? []).filter((o) => o.executed);
  const open = (orders.data ?? []).filter((o) => o.status === 1);
  const usdgDecimals = market.data?.usdgDecimals ?? 6;
  const tokenDecimals = market.data?.tokenDecimals ?? 18;
  const now = Date.now();

  return (
    <div className="pt-10">
      <h1 data-ch="Overview" className="page-title">
        Verify the <em>agent</em>
      </h1>
      <p className="mt-2 max-w-2xl text-muted">
        Everything on this page is read live from {network.nearName} and {network.chainName} in your browser. Your browser reads both chains directly. The one exception is the agent&apos;s online status, which this site relays from the agent&apos;s own status page.
      </p>

      <section className="mt-10">
        <SectionTitle index="01" title="What runs where" />
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="text-xs text-faint">
              <tr className="border-b border-line">
                <th className="px-4 py-2.5 font-normal">Part</th>
                <th className="px-4 py-2.5 font-normal">Runs on</th>
                <th className="px-4 py-2.5 font-normal">On {network.networkWord}</th>
              </tr>
            </thead>
            <tbody className="[&_td]:px-4 [&_td]:py-2.5 [&_tr]:border-b [&_tr]:border-line [&_tr:last-child]:border-0">
              <tr>
                <td>Order key</td>
                <td>NEAR MPC confidential key derivation, released only to a registered agent of the contract</td>
                <td><Pill tone="done">Real</Pill></td>
              </tr>
              <tr>
                <td>Agent</td>
                <td>{deployment.tee.platform}, dstack {deployment.tee.dstackVersion}, {deployment.tee.instanceType}</td>
                <td>{network.mainnet ? <Pill tone="done">Real</Pill> : <Pill tone="wait">Real, runs in test windows</Pill>}</td>
              </tr>
              <tr>
                <td>Fill signatures</td>
                <td>NEAR Chain Signatures ({deployment.near.mpcContractId}), hash-only signing with an hourly cap</td>
                <td><Pill tone="done">Real</Pill></td>
              </tr>
              <tr>
                <td>Onchain checks</td>
                <td>VeilstopEscrow: commitment, fresh price, trigger, slippage floor and pool deviation on every fill</td>
                <td><Pill tone="done">Real</Pill></td>
              </tr>
              <tr>
                <td>Price feed and pool</td>
                {network.mainnet ? (
                  <td>The Chainlink price feed and the Uniswap v3 pool of each market ({deployment.markets.map((m) => m.symbol).join(", ")}) on {network.chainName}</td>
                ) : (
                  <td>
                    Testnet has no Chainlink feed or Uniswap v3, so Mistline runs its own feed and pool per market. A mirror script on our server copies the mainnet
                    Chainlink price of each market ({deployment.markets.map((m) => m.symbol).join(", ")}) every 5 minutes while mainnet is fresh, so testnet goes
                    stale when mainnet does.
                  </td>
                )}
                <td>{network.mainnet ? <Pill tone="done">Real</Pill> : <Pill tone="muted">Stand-in</Pill>}</td>
              </tr>
              <tr>
                <td>Private copilot</td>
                <td>
                  NEAR AI Cloud private inference (GLM 5.3 Flash in an attested enclave). The browser verifies the attestation, encrypts the chat to the model key and
                  requires an enclave-signed receipt. A Pages Function on this site adds the API key and forwards only encrypted chat for this model, rate limited per
                  address. It never sees the plaintext and cannot place orders.
                </td>
                <td><Pill tone="done">Real</Pill></td>
              </tr>
              <tr>
                <td>Earnings dates</td>
                <td>
                  A second Pages Function reads report dates and regular-session prices from Nasdaq for the ticket&apos;s earnings note. The browser sends it only the
                  ticker, every visitor gets the same cached answer, and it has no key and no part in orders or fills.
                </td>
                <td><Pill tone="muted">Info only</Pill></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div className="mt-10 grid gap-6 lg:grid-cols-2">
        <section className="min-w-0">
          <SectionTitle index="02" title="Agent contract on NEAR" />
          <dl className="card px-4 py-1">
            <Fact label="Contract">
              <ExtLink href={nearAccount(deployment.near.agentContractId)}>{deployment.near.agentContractId}</ExtLink>
            </Fact>
            <Fact label="Requires a TEE">
              {info.data ? info.data.requires_tee ? <Pill tone="done" wrap>Yes, real attestation only</Pill> : <Pill tone="warn" wrap>No, local mode</Pill> : <Skeleton />}
            </Fact>
            <Fact label="Owner">{info.data?.owner_id ?? <Skeleton className="h-4 w-40" />}</Fact>
            <Fact label="Attestation window">
              {info.data ? `${Number(info.data.attestation_expiration_time_ms) / 86_400_000} days, then the agent must register again` : <Skeleton className="h-4 w-40" />}
            </Fact>
            <Fact label="Order public key" mono>
              {orderKey.error ? <Pill tone="warn">{orderKey.error.message}</Pill> : orderKey.data === null ? "not published" : orderKey.data ?? <Skeleton className="h-4 w-56" />}
            </Fact>
            <Fact label="Order key version">
              {orderKeyVersion.error ? (
                <Pill tone="warn">{orderKeyVersion.error.message}</Pill>
              ) : orderKeyVersion.data ? (
                `v${orderKeyVersion.data}${orderKeyVersion.data > 1 ? `, rotated ${orderKeyVersion.data - 1} time${orderKeyVersion.data > 2 ? "s" : ""} by the owner` : ", never rotated"}`
              ) : (
                <Skeleton className="h-4 w-24" />
              )}
            </Fact>
            <Fact label="Signatures this hour">{budget.data ? `${budget.data.used} of ${budget.data.max}` : <Skeleton />}</Fact>
          </dl>
          {info.error && <ErrorLine>NEAR read failed: {info.error.message}</ErrorLine>}
        </section>

        <section className="min-w-0">
          <SectionTitle index="03" title="Approved code" />
          <dl className="card px-4 py-1">
            <Fact label="Approved sets">{approved.data ? approved.data.length : <Skeleton />}</Fact>
            <Fact label="App compose" mono>
              {current?.app_compose_hash_payload ?? <Skeleton className="h-4 w-56" />}
            </Fact>
            <Fact label="Served file">
              {compose.data && current ? (
                compose.data.hash === current.app_compose_hash_payload ? (
                  <Pill tone="done" wrap>
                    <a href="/data/app-compose.json" target="_blank" rel="noreferrer">
                      app-compose.json hashes to the approved value
                    </a>
                  </Pill>
                ) : (
                  <Pill tone="warn" wrap>app-compose.json does not match ({shortHex(compose.data.hash)})</Pill>
                )
              ) : (
                <Skeleton className="h-5 w-56" />
              )}
            </Fact>
            <Fact label="Image" mono>
              {compose.data?.image ?? <Skeleton className="h-4 w-56" />}
            </Fact>
            <Fact label="MRTD" mono>
              {current?.rtmrs.mrtd ?? <Skeleton className="h-4 w-56" />}
            </Fact>
            <Fact label="RTMR0 to 2" mono>
              {current ? [current.rtmrs.rtmr0, current.rtmrs.rtmr1, current.rtmrs.rtmr2].map((r) => <span key={r} className="block">{r}</span>) : <Skeleton className="h-4 w-56" />}
            </Fact>
            <Fact label="MPC CKD key">
              {compose.data && compose.data.mpcKey === undefined ? (
                <Pill tone="muted" wrap>Not pinned in this compose, the agent reads it from NEAR RPC</Pill>
              ) : compose.data && mpcKey.data ? (
                compose.data.mpcKey === mpcKey.data ? (
                  <Pill tone="done" wrap>Pinned in the compose, equal to the MPC contract&apos;s domain 2 key</Pill>
                ) : (
                  <Pill tone="warn" wrap>The compose pins another key than the MPC contract answers</Pill>
                )
              ) : mpcKey.error ? (
                <Pill tone="warn">MPC read failed</Pill>
              ) : (
                <Skeleton className="h-5 w-56" />
              )}
              {compose.data?.mpcKey && <span className="num mt-1 block text-[0.75rem] text-faint">{shortHex(compose.data.mpcKey, 18, 8)}</span>}
            </Fact>
            <Fact label="Key provider">
              {current ? (
                <>
                  <span className="block">{KMS[current.key_provider_event_digest] ?? "Unknown KMS"}</span>
                  <span className="num block text-[0.75rem] text-faint">{shortHex(current.key_provider_event_digest, 12, 8)}</span>
                </>
              ) : (
                <Skeleton className="h-4 w-56" />
              )}
            </Fact>
          </dl>
          <p className="mt-2 text-xs text-faint">
            The contract accepts an agent only if Intel&apos;s signed quote shows exactly these values.{" "}
            {reproduced
              ? `MRTD and RTMR0 to 2 are recomputed below with dstack-mr from the public dstack ${reproduced.dstackVersion} image.`
              : `The RTMRs come from Phala's dstack ${deployment.tee.dstackVersion} image and have not yet been recomputed with dstack-mr.`}
          </p>
        </section>
      </div>

      {reproduced && (
        <section className="mt-10">
          <SectionTitle index="04" title="Reproduce the measurements">
            {reproducedDiffer === undefined ? (
              <Skeleton className="h-5 w-56" />
            ) : reproducedDiffer.length === 0 ? (
              <Pill tone="done" wrap>dstack-mr gives the approved MRTD and RTMR0 to 2</Pill>
            ) : (
              <Pill tone="warn" wrap>The approved set differs in {reproducedDiffer.join(", ")}</Pill>
            )}
          </SectionTitle>
          <p className="mb-3 max-w-3xl text-sm text-muted">
            Anyone can recompute the four boot registers from public artifacts with dstack-mr, Phala&apos;s measurement tool, built from the dstack source at the tag of the
            guest OS the agent boots. You need bash, curl, git and Docker. RTMR3 is not precomputed: it carries the app compose hash and the key provider, which the
            contract checks against the approved values above. RTMR0 also covers the ACPI tables, which come from the QEMU build in Phala&apos;s dstack verifier image.
          </p>
          <dl className="card mb-3 px-4 py-1">
            <Fact label="OS image" mono>
              dstack-{reproduced.dstackVersion}, os_image_hash {reproduced.osImageHash}
            </Fact>
            <Fact label="dstack-mr" mono>
              {reproduced.dstackMr.tag} at {reproduced.dstackMr.commit}
            </Fact>
            <Fact label="VM">
              {reproduced.instanceType}, {reproduced.cpu} vCPU, {reproduced.memory} memory. Phala&apos;s hosts add the TD pages in two passes and keep the legacy PIC on, as QEMU 8 does,
              hence <span className="num">{reproduced.flags.join(" ")}</span>
            </Fact>
            <Fact label="Last run">{formatUtc(Date.parse(reproduced.at) / 1000)}</Fact>
          </dl>
          <pre className="card overflow-x-auto p-4 text-[0.75rem] leading-relaxed">
            <code>{reproduceCommands(reproduced, { contractId: deployment.near.agentContractId, rpcUrl: `https://rpc.${deployment.near.network}.near.org` }).join("\n")}</code>
          </pre>
          <p className="mt-3 mb-1 text-xs text-faint">Expected output</p>
          <pre className="card overflow-x-auto p-4 text-[0.75rem] leading-relaxed">
            <code>{JSON.stringify(reproduced.rtmrs, null, 2)}</code>
          </pre>
          <p className="mt-2 text-xs text-faint">
            From a clone of the Mistline repository, <span className="num">cd agent &amp;&amp; npm run measurements</span> runs the same steps and compares the result with the
            contract&apos;s approved set.
          </p>
        </section>
      )}

      <section className="mt-10">
        <SectionTitle index={reproduced ? "05" : "04"} title="Registered agents" />
        <div className="card mb-3 px-5 py-2">
          <dl>
            <Fact label="Liveness">
              {liveness.state === "checking" ? (
                <Skeleton className="h-5 w-48" />
              ) : (
                <span className="flex flex-wrap items-center gap-2">
                  <Pill tone={agentPill.tone} wrap>
                    <Dot tone={agentPill.tone} />
                    {{ online: "Online", stalled: "Stalled", offline: "Offline", checking: "Checking" }[liveness.state]}
                  </Pill>
                  <span className="text-muted">{liveness.reason}</span>
                </span>
              )}
            </Fact>
            {live?.agentAccountId && (
              <Fact label="Answering agent" mono>
                <ExtLink href={nearAccount(live.agentAccountId)}>{shortHex(live.agentAccountId, 8, 6)}</ExtLink>
              </Fact>
            )}
            {live?.startedAt && <Fact label="Running since">{formatUtc(Date.parse(live.startedAt) / 1000)}</Fact>}
            {deployment.tee.statusUrl && (
              <Fact label="Status page">
                <ExtLink href={deployment.tee.statusUrl}>The agent&apos;s own /status</ExtLink>
              </Fact>
            )}
          </dl>
          <p className="pb-2 pt-1 text-xs text-faint">
            A registered entry only proves an attested agent started: the contract checks an agent when it calls, so a dead machine stays listed until its attestation runs out or someone prunes it. This site
            therefore also reads the agent&apos;s status page (through its own relay, cached 15 seconds) and calls the agent stalled when its trigger loop has not ticked for {STALE_TICK_MS / 60_000} minutes. The page
            carries health numbers only, never an order.
          </p>
        </div>
        {agents.data && agents.data.length === 0 && (
          <p className="card p-5 text-sm text-muted">
            No agent is registered right now.{network.mainnet ? "" : " On testnet the attested agent runs during test windows."} Open orders wait in escrow and can still be cancelled. Fills resume when an agent registers with a fresh attestation.
          </p>
        )}
        {agents.data && agents.data.length > 0 && (
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="text-xs text-faint">
                <tr className="border-b border-line">
                  <th className="px-4 py-2.5 font-normal">Agent account</th>
                  <th className="px-4 py-2.5 font-normal">Platform ID (PPID)</th>
                  <th className="px-4 py-2.5 font-normal">Valid until</th>
                  <th className="px-4 py-2.5 font-normal">Code</th>
                </tr>
              </thead>
              <tbody className="[&_td]:px-4 [&_td]:py-2.5">
                {agents.data.map((a) => (
                  <tr key={a.account_id} className="border-b border-line last:border-0">
                    <td className="num text-xs">
                      <ExtLink href={nearAccount(a.account_id)}>{shortHex(a.account_id, 8, 6)}</ExtLink>
                    </td>
                    <td className="num text-xs">{a.ppid}</td>
                    <td>{Number(a.valid_until_ms) > now ? formatUtc(Number(a.valid_until_ms) / 1000) : <Pill tone="warn">Expired</Pill>}</td>
                    <td>{current && same(a.measurements, current) ? <Pill tone="done">Approved</Pill> : <Pill tone="warn">Not the current set</Pill>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {agents.error && <ErrorLine>NEAR read failed: {agents.error.message}</ErrorLine>}
      </section>

      <section className="mt-10">
        <SectionTitle index={reproduced ? "06" : "05"} title="Agent address on Robinhood Chain" />
        <dl className="card px-4 py-1">
          <Fact label="Escrow accepts" mono>
            {escrowAgent.data ? <ExtLink href={explorerAddress(escrowAgent.data)}>{escrowAgent.data}</ExtLink> : <Skeleton className="h-4 w-72" />}
          </Fact>
          <Fact label="Derived for the contract" mono>
            {deployment.tee.evmAddress}
          </Fact>
          <Fact label="Match">
            {escrowAgent.data ? (
              escrowAgent.data === deployment.tee.evmAddress ? (
                <Pill tone="done" wrap>Only the NEAR agent contract's key can fill orders</Pill>
              ) : (
                <Pill tone="warn" wrap>The escrow points at another address</Pill>
              )
            ) : (
              <Skeleton />
            )}
          </Fact>
        </dl>
        <p className="mt-2 text-xs text-faint">
          The address is derived by NEAR Chain Signatures from the agent contract's account and the path veilstop-robinhood-1. No single machine holds its private key.
        </p>
      </section>

      <section className="mt-10">
        <SectionTitle index={reproduced ? "07" : "06"} title="Owner changes" />
        <dl className="card px-4 py-1">
          <Fact label="Change delay">
            {ownerChanges.data === undefined ? (
              <Skeleton />
            ) : ownerChanges.data === null ? (
              <Pill tone="warn" wrap>This escrow applies owner changes at once</Pill>
            ) : ownerChanges.data.changeDelay === 0n ? (
              <Pill tone="warn" wrap>None: this escrow was deployed with no delay, so queued changes can apply at once</Pill>
            ) : (
              formatDelay(ownerChanges.data.changeDelay)
            )}
          </Fact>
          {ownerChanges.data && (
            <>
              <Fact label="Queued agent change">
                {ownerChanges.data.agent ? (
                  <>
                    <span className="num block">
                      <ExtLink href={explorerAddress(ownerChanges.data.agent.agent)}>{ownerChanges.data.agent.agent}</ExtLink>
                    </span>
                    <QueuedState readyAt={ownerChanges.data.agent.readyAt} gracePeriod={ownerChanges.data.gracePeriod} now={now} />
                  </>
                ) : (
                  "None"
                )}
              </Fact>
              {deployment.markets.map((m) => {
                const queued = ownerChanges.data!.markets.find((q) => q.token === m.token);
                return (
                  <Fact key={m.token} label={`Queued ${m.symbol} market change`}>
                    {queued ? (
                      <>
                        <QueuedMarketDetail input={queued.input} current={queued.current} />
                        <QueuedState readyAt={queued.readyAt} gracePeriod={ownerChanges.data!.gracePeriod} now={now} />
                      </>
                    ) : (
                      "None"
                    )}
                  </Fact>
                );
              })}
            </>
          )}
        </dl>
        {ownerChanges.error && <ErrorLine>Escrow read failed: {ownerChanges.error.message.split("\n")[0]}</ErrorLine>}
        {ownerChanges.data === null ? (
          <p className="mt-2 text-xs text-faint">This escrow was deployed before the change delay existed, so its owner can switch the agent address or a market's feed and pool at once.</p>
        ) : (
          <p className="mt-2 text-xs text-faint">
            A new agent address, or a new feed, pool or check for an existing market, waits this long after the owner queues it, so you can cancel your orders before it applies. A queued change lapses
            {ownerChanges.data ? ` ${formatDelay(ownerChanges.data.gracePeriod)}` : ""} after it becomes ready. Pausing, disabling a market, enabling it again on the same settings and order limits take effect at once.
          </p>
        )}
      </section>

      <section className="mt-10">
        <SectionTitle index={reproduced ? "08" : "07"} title="Fills">
          <span className="text-sm text-muted">
            {orders.data ? (
              <>
                {open.length} open {open.length === 1 ? "order" : "orders"} with <span className="sealed mx-1" /> sealed triggers
              </>
            ) : null}
          </span>
        </SectionTitle>
        <p className="mb-3 text-sm text-muted">A trigger becomes public only when its order fills. Until then the chain holds a commitment and the agent holds the ciphertext.</p>
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[44rem] text-left text-sm">
            <thead className="text-xs text-faint">
              <tr className="border-b border-line">
                <th className="px-4 py-2.5 font-normal">Order</th>
                <th className="px-4 py-2.5 font-normal">Market</th>
                <th className="px-4 py-2.5 font-normal">Revealed trigger</th>
                <th className="px-4 py-2.5 font-normal">Feed at fill</th>
                <th className="px-4 py-2.5 font-normal">Pool</th>
                <th className="px-4 py-2.5 font-normal">Received, floor</th>
                <th className="px-4 py-2.5 font-normal">Transaction</th>
              </tr>
            </thead>
            <tbody className="[&_td]:px-4 [&_td]:py-2.5">
              {orders.isPending && (
                <tr>
                  <td colSpan={7} className="text-muted">
                    Reading the escrow
                  </td>
                </tr>
              )}
              {fills.map((o) => (
                <tr key={o.id.toString()} className="border-b border-line last:border-0">
                  <td className="num">#{o.id.toString()}</td>
                  <td>{marketOf(o.token)?.symbol ?? shortHex(o.token)}</td>
                  <td>
                    {o.executed!.kind === KIND_TRAILING_STOP ? (
                      <>
                        Trailing {formatBps(o.executed!.trailBps)}{" "}
                        <span className="block text-xs text-faint">
                          from peak <span className="num">${formatPrice(o.executed!.peakPrice)}</span>, round <span className="num">{(o.executed!.peakRoundId & ((1n << 64n) - 1n)).toString()}</span>
                        </span>
                      </>
                    ) : o.buy ? (
                      <>
                        {o.executed!.kind === KIND_BUY_LIMIT ? "Dip buy" : "Breakout buy"} <span className="num">${formatPrice(o.executed!.triggerPrice)}</span>
                      </>
                    ) : (
                      <>
                        {o.executed!.kind === KIND_STOP_LOSS ? "Stop" : "Take-profit"} <span className="num">${formatPrice(o.executed!.triggerPrice)}</span>
                      </>
                    )}
                  </td>
                  <td className="num">
                    ${formatPrice(o.executed!.feedPrice)}
                    <span className="block text-xs text-faint">{formatUtc(o.executed!.feedUpdatedAt)}</span>
                  </td>
                  <td className="num">${formatPrice(o.executed!.poolPrice)}</td>
                  <td className="num">
                    {o.buy ? (
                      <>
                        <span className="text-done">{formatUnits(o.executed!.amountOut, tokenDecimals, 4, 4)}</span>
                        <span className="text-faint">, {formatUnits(o.executed!.minOut, tokenDecimals, 4, 4)} {marketOf(o.token)?.symbol ?? "tokens"}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-done">{formatUnits(o.executed!.amountOut, usdgDecimals, 2, 2)}</span>
                        <span className="text-faint">, {formatUnits(o.executed!.minOut, usdgDecimals, 2, 2)} USDG</span>
                      </>
                    )}
                  </td>
                  <td className="num text-xs">
                    <ExtLink href={explorerTx(o.executed!.tx)}>{shortHex(o.executed!.tx)}</ExtLink>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {orders.error && <ErrorLine>Escrow read failed: {orders.error.message.split("\n")[0]}</ErrorLine>}
      </section>

      <section className="mt-10">
        <SectionTitle index={reproduced ? "09" : "08"} title="Measurement history" />
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead className="text-xs text-faint">
              <tr className="border-b border-line">
                <th className="px-4 py-2.5 font-normal">When</th>
                <th className="px-4 py-2.5 font-normal">Call</th>
                <th className="px-4 py-2.5 font-normal">App compose</th>
                <th className="px-4 py-2.5 font-normal">MRTD</th>
                <th className="px-4 py-2.5 font-normal">Transaction</th>
              </tr>
            </thead>
            <tbody className="[&_td]:px-4 [&_td]:py-2.5">
              {history.isPending && (
                <tr>
                  <td colSpan={5} className="text-muted">
                    Reading NearBlocks and the transactions
                  </td>
                </tr>
              )}
              {history.data?.map((h) => (
                <tr key={h.hash} className="border-b border-line last:border-0">
                  <td>{formatUtc(h.timeMs / 1000)}</td>
                  <td>{h.failed ? <Pill tone="warn">Failed</Pill> : h.method === "approve_measurements" ? "Approve" : "Remove"}</td>
                  <td className="num text-xs">
                    {h.composeHash ? shortHex(h.composeHash, 8, 4) : "–"}
                    {h.composeHash === current?.app_compose_hash_payload && <span className="ml-2 text-done">current</span>}
                  </td>
                  <td className="num text-xs">{h.mrtd ? shortHex(h.mrtd, 8, 4) : "–"}</td>
                  <td className="num text-xs">
                    <ExtLink href={nearTx(h.hash)}>{shortHex(h.hash, 6, 4)}</ExtLink>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {history.error && <ErrorLine>History read failed: {history.error.message}</ErrorLine>}
        <p className="mt-2 text-xs text-faint">The list comes from NearBlocks, and each row's values from the transaction itself on an archival NEAR RPC.</p>
      </section>
    </div>
  );
}
