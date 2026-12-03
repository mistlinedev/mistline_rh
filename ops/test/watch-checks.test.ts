import { test } from "node:test";
import assert from "node:assert/strict";

import { easternDate, LAST_CALENDAR_YEAR, marketMsBetween, NYSE_EARLY_CLOSES, NYSE_HOLIDAYS, sessionOn } from "../src/market-hours.ts";
import {
  CHAIN_FAILURE_ALERT_RUNS,
  chainRpcUrl,
  decideChecks,
  decodeLatestRound,
  DEFAULT_FEED_STALE_MINUTES,
  formatUnits,
  parseChecksState,
  parseFeedLimits,
  parseMarketHours,
  parseUnits,
  type ChecksConfig,
  type ChecksState,
  type Readings,
} from "../src/watch-checks.ts";

const HOUR = 3_600_000;
const MIN = 60_000;
const at = (iso: string) => Date.parse(iso);
const sec = (iso: string) => at(iso) / 1000;

// --- market hours -------------------------------------------------------------------------------

test("sessions follow US Eastern time across daylight saving", () => {
  // Winter: 09:30 ET is 14:30 UTC. Summer: 13:30 UTC.
  assert.deepEqual(sessionOn("2026-12-02", "regular"), { openMs: at("2026-12-02T14:30:00Z"), closeMs: at("2026-12-02T21:00:00Z") });
  assert.deepEqual(sessionOn("2026-07-15", "regular"), { openMs: at("2026-07-15T13:30:00Z"), closeMs: at("2026-07-15T20:00:00Z") });
  assert.deepEqual(sessionOn("2026-12-02", "extended"), { openMs: at("2026-12-02T09:00:00Z"), closeMs: at("2026-12-03T01:00:00Z") });
  // The Monday after the March switch (2027-03-14) is already on summer time.
  assert.equal(sessionOn("2027-03-15", "regular")!.openMs, at("2027-03-15T13:30:00Z"));
  assert.equal(easternDate(at("2026-12-03T03:00:00Z")), "2026-12-02", "22:00 ET is still the 2nd");
});

test("weekends and NYSE holidays have no session, early closes end at 13:00 ET", () => {
  assert.equal(sessionOn("2026-12-05", "regular"), undefined, "Saturday");
  assert.equal(sessionOn("2026-12-06", "extended"), undefined, "Sunday");
  assert.equal(sessionOn("2026-11-26", "regular"), undefined, "Thanksgiving");
  assert.equal(sessionOn("2026-12-25", "extended"), undefined, "Christmas");
  assert.deepEqual(sessionOn("2026-12-24", "regular"), { openMs: at("2026-12-24T14:30:00Z"), closeMs: at("2026-12-24T18:00:00Z") });
  assert.equal(sessionOn("2026-11-27", "extended")!.closeMs, at("2026-11-27T22:00:00Z"), "17:00 ET");
  // Every listed date is a weekday inside the covered years.
  for (const d of [...NYSE_HOLIDAYS, ...NYSE_EARLY_CLOSES]) {
    const day = new Date(`${d}T12:00:00Z`).getUTCDay();
    assert.ok(day >= 1 && day <= 5, d);
    assert.ok(Number(d.slice(0, 4)) <= LAST_CALENDAR_YEAR, d);
  }
});

test("market time between two instants counts only sessions", () => {
  // Friday close to Monday open: a 65.5 hour gap with no market time.
  assert.equal(marketMsBetween(at("2026-12-04T21:00:00Z"), at("2026-12-07T14:30:00Z"), "regular"), 0);
  // Friday 15:00 ET to Monday 10:30 ET: one hour on each side.
  assert.equal(marketMsBetween(at("2026-12-04T20:00:00Z"), at("2026-12-07T15:30:00Z"), "regular"), 2 * HOUR);
  // Wednesday before Thanksgiving 15:00 ET to Friday (early close) 12:00 ET: 1 h + 2.5 h.
  assert.equal(marketMsBetween(at("2026-11-25T20:00:00Z"), at("2026-11-27T17:00:00Z"), "regular"), 3.5 * HOUR);
  // A whole trading week.
  assert.equal(marketMsBetween(at("2026-11-30T00:00:00Z"), at("2026-12-05T00:00:00Z"), "regular"), 5 * 6.5 * HOUR);
  assert.equal(marketMsBetween(at("2026-11-30T00:00:00Z"), at("2026-12-05T05:00:00Z"), "extended"), 5 * 16 * HOUR);
  assert.equal(marketMsBetween(at("2026-12-02T15:00:00Z"), at("2026-12-02T15:00:00Z"), "regular"), 0);
  assert.equal(marketMsBetween(at("2026-12-02T16:00:00Z"), at("2026-12-02T15:00:00Z"), "regular"), 0, "backwards is zero");
});

// --- config parsing ---------------------------------------------------------------------------------

test("amounts, feed limits and the market hours setting parse strictly", () => {
  assert.equal(parseUnits("0.001", 18, "X"), 10n ** 15n);
  assert.equal(parseUnits("3", 24, "X"), 3n * 10n ** 24n);
  assert.equal(parseUnits("1.5", 24, "X"), 15n * 10n ** 23n);
  assert.throws(() => parseUnits("-1", 18, "AGENT_MIN_ETH"), /AGENT_MIN_ETH/);
  assert.throws(() => parseUnits("1e3", 18, "X"));
  assert.equal(formatUnits(1_234_567_890_000_000n, 18, 6), "0.001234");
  assert.equal(formatUnits(3n * 10n ** 24n, 24, 3), "3");

  assert.equal(parseFeedLimits(undefined)("TSLA"), DEFAULT_FEED_STALE_MINUTES * MIN);
  const limits = parseFeedLimits("300, aapl=720");
  assert.equal(limits("TSLA"), 300 * MIN);
  assert.equal(limits("AAPL"), 720 * MIN);
  assert.throws(() => parseFeedLimits("TSLA=soon"), /FEED_STALE_MINUTES/);
  assert.throws(() => parseFeedLimits("0"), /FEED_STALE_MINUTES/);

  assert.equal(parseMarketHours(undefined), "regular");
  assert.equal(parseMarketHours("extended"), "extended");
  assert.throws(() => parseMarketHours("always"), /FEED_HOURS/);
});

test("latestRoundData return data decodes, anything else is a failed read", () => {
  const w = (n: bigint) => n.toString(16).padStart(64, "0");
  const hex = `0x${w((1n << 64n) + 7n)}${w(41_880_000_000n)}${w(1_764_680_000n)}${w(1_764_680_400n)}${w(7n)}`;
  assert.deepEqual(decodeLatestRound(hex), { roundId: (1n << 64n) + 7n, answer: 41_880_000_000n, updatedAtSec: 1_764_680_400 });
  assert.equal(decodeLatestRound("0x"), undefined);
  assert.equal(decodeLatestRound(`0x${w(1n)}${w(1n)}${w(1n)}${w(0n)}${w(1n)}`), undefined, "no time");
});

test("a saved checks state keeps only well formed fields", () => {
  assert.equal(parseChecksState(undefined), undefined);
  assert.equal(parseChecksState([1]), undefined);
  assert.deepEqual(parseChecksState({ agentEthLow: true, sponsorLow: "no", staleFeeds: ["TSLA"], chainFailures: 2, calendarWarnedYear: 2028 }), {
    agentEthLow: true,
    staleFeeds: ["TSLA"],
    chainFailures: 2,
    calendarWarnedYear: 2028,
  });
  assert.deepEqual(parseChecksState({ staleFeeds: [1], chainFailures: -1 }), {});
});

// --- decisions ----------------------------------------------------------------------------------------

const ETH = 10n ** 18n;
const NEAR = 10n ** 24n;
const config: ChecksConfig = {
  agentEth: { address: "0x33bdE2dA8e28817D8AbbB816285C8DAc9712fc93", minWei: ETH / 1000n },
  sponsor: { account: "sponsor.testnet", minYocto: 3n * NEAR },
  feedLimitMs: parseFeedLimits("420,AAPL=720"),
  marketHours: "regular",
};
const readings = (over: Partial<Readings> = {}): Readings => ({ agentEthWei: ETH / 100n, sponsorYocto: 5n * NEAR, feeds: [], ...over });

test("the agent's ETH alerts once when it drops below the limit and once when it is topped up", () => {
  const now = at("2026-12-02T12:00:00Z");
  let s: ChecksState = {};
  let r = decideChecks(s, readings(), now, config);
  assert.deepEqual(r.lines, [], "a good first read stays quiet");
  r = decideChecks(r.state, readings({ agentEthWei: ETH / 2000n }), now, config);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /agent's Robinhood Chain address 0x33bd.* holds 0\.0005 ETH, below 0\.001 ETH/);
  s = r.state;
  assert.deepEqual(decideChecks(s, readings({ agentEthWei: ETH / 3000n }), now, config).lines, [], "no repeat while low");
  assert.deepEqual(decideChecks(s, readings({ agentEthWei: undefined }), now, config).state.agentEthLow, true, "a failed read keeps the state");
  r = decideChecks(s, readings({ agentEthWei: ETH / 50n }), now, config);
  assert.deepEqual(r.lines, ["Mistline watch: the agent's ETH is back above the limit, 0.02 ETH."]);
  assert.match(decideChecks({}, readings({ agentEthWei: 0n }), now, config).lines[0] ?? "", /holds 0 ETH/, "a low first read alerts");
  assert.deepEqual(decideChecks({}, readings({ agentEthWei: 0n }), now, { ...config, agentEth: undefined }).lines, [], "off when not configured");
});

test("the sponsor's NEAR alerts once when it drops below the limit and once when it is topped up", () => {
  const now = at("2026-12-02T12:00:00Z");
  const low = decideChecks({ sponsorLow: false }, readings({ sponsorYocto: 2_500_000_000_000_000_000_000_000n }), now, config);
  assert.deepEqual(low.lines, ["Mistline watch: the NEAR sponsor sponsor.testnet has 2.5 NEAR available, below 3 NEAR. A new agent boot may not get funded. Top it up."]);
  assert.deepEqual(decideChecks(low.state, readings({ sponsorYocto: 2n * NEAR }), now, config).lines, []);
  assert.deepEqual(decideChecks(low.state, readings({ sponsorYocto: 3n * NEAR }), now, config).lines, ["Mistline watch: the NEAR sponsor is back above the limit, 3 NEAR."]);
  assert.deepEqual(decideChecks({}, readings({ sponsorYocto: 0n }), now, { ...config, sponsor: undefined }).lines, []);
});

test("a feed quiet over a weekend is not stale, the same quiet on weekdays is", () => {
  // Last TSLA round Friday 2026-12-04 15:59 ET. Monday 09:00 ET it is 65 hours old with one minute of market time.
  const friday = sec("2026-12-04T20:59:00Z");
  const monday = at("2026-12-07T14:00:00Z");
  assert.deepEqual(decideChecks({}, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: friday }] }), monday, config).lines, []);
  // Monday after the close it is 1 min + 6.5 h, still under the 7 h limit.
  assert.deepEqual(decideChecks({}, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: friday }] }), at("2026-12-07T21:31:00Z"), config).lines, []);
  // Still no round on Tuesday at 10:30 ET: 1 min + 6.5 h + 1 h of market time, above 7 h.
  const r = decideChecks({}, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: friday }] }), at("2026-12-08T15:30:00Z"), config);
  assert.deepEqual(r.state.staleFeeds, ["TSLA"]);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /the TSLA feed has published no round for 7\.5 h of regular market hours \(last round 2026-12-04 20:59 UTC, limit 7\.0 h\)/);
});

test("a stale feed alerts once, recovers once, per market, and holidays do not count", () => {
  const tsla = { symbol: "TSLA", updatedAtSec: sec("2026-12-01T14:30:00Z") };
  const aapl = { symbol: "AAPL", updatedAtSec: sec("2026-12-01T14:30:00Z") };
  // Tuesday 09:30 ET to Wednesday 11:00 ET: 6.5 h + 1.5 h = 8 h of market time.
  const now = at("2026-12-02T16:00:00Z");
  const r = decideChecks({}, readings({ feeds: [tsla, aapl] }), now, config);
  assert.deepEqual(r.state.staleFeeds, ["TSLA"], "AAPL has a 12 hour limit");
  assert.equal(r.lines.length, 1);
  const again = decideChecks(r.state, readings({ feeds: [tsla, aapl] }), now + HOUR, config);
  assert.deepEqual(again.lines, [], "no repeat");
  assert.deepEqual(decideChecks(r.state, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: undefined }] }), now, config).state.staleFeeds, ["TSLA"], "a failed read keeps it");
  const back = decideChecks(again.state, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: sec("2026-12-02T17:00:00Z") }, aapl] }), now + HOUR, config);
  assert.deepEqual(back.lines, ["Mistline watch: the TSLA feed is publishing again, last round 2026-12-02 17:00 UTC."]);
  assert.deepEqual(back.state.staleFeeds, []);

  // Wednesday before Thanksgiving 10:00 ET to Friday 12:00 ET, the early close day: 6 h + 0 + 2.5 h.
  const holiday = decideChecks({}, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: sec("2026-11-25T15:00:00Z") }] }), at("2026-11-27T17:00:00Z"), config);
  assert.deepEqual(holiday.state.staleFeeds, ["TSLA"]);
  const beforeOpen = decideChecks({}, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: sec("2026-11-25T15:00:00Z") }] }), at("2026-11-27T14:00:00Z"), config);
  assert.deepEqual(beforeOpen.lines, [], "Thanksgiving itself adds no market time");
});

test("a market removed from the deployment drops out of the stale list", () => {
  const now = at("2026-12-02T16:00:00Z");
  const tsla = { symbol: "TSLA", updatedAtSec: sec("2026-12-02T15:00:00Z") };
  const r = decideChecks({ staleFeeds: ["AMZN", "TSLA"] }, readings({ feeds: [{ symbol: "TSLA", updatedAtSec: undefined }] }), now, config);
  assert.deepEqual(r.state.staleFeeds, ["TSLA"], "AMZN is gone, TSLA only failed to read");
  assert.deepEqual(r.lines, []);
  const gone = decideChecks({ staleFeeds: ["AMZN"] }, readings({ feeds: [tsla] }), now, config);
  assert.deepEqual(gone.state.staleFeeds, []);
  assert.deepEqual(gone.lines, [], "a removed market sends no recovery message");
});

test("the Robinhood Chain RPC comes from the env or the chain id, and a missing one throws when something needs it", () => {
  assert.equal(chainRpcUrl(undefined, 4663, 3, undefined), "https://rpc.mainnet.chain.robinhood.com");
  assert.equal(chainRpcUrl(" https://rpc.example ", 1, 3, "0x1"), "https://rpc.example");
  assert.equal(chainRpcUrl("", 99, 0, undefined), undefined, "nothing to check, nothing to read");
  assert.throws(() => chainRpcUrl(undefined, 99, 2, undefined), /No Robinhood Chain RPC for chain id 99: set ROBINHOOD_RPC_URL/);
  assert.throws(() => chainRpcUrl("  ", undefined, 0, "0x33bdE2dA8e28817D8AbbB816285C8DAc9712fc93"), /chain id \(none\)/);
});

test("only a run with no Robinhood Chain read at all counts as blind, and it alerts once", () => {
  const now = at("2026-12-02T12:00:00Z");
  const blind = readings({ agentEthWei: undefined, feeds: [{ symbol: "TSLA" }, { symbol: "AMZN" }] });
  let s: ChecksState = {};
  const sent: string[] = [];
  for (let i = 0; i < CHAIN_FAILURE_ALERT_RUNS + 2; i++) {
    const r = decideChecks(s, blind, now, config);
    sent.push(...r.lines);
    s = r.state;
  }
  assert.deepEqual(sent, ["Mistline watch: could not read Robinhood Chain 3 times in a row, so the balance and feed checks are blind. Check the RPC."]);
  // One good feed read resets the count.
  assert.equal(decideChecks(s, readings({ agentEthWei: undefined, feeds: [{ symbol: "TSLA", updatedAtSec: now / 1000 }] }), now, config).state.chainFailures, 0);
});

test("past the last calendar year the watch says so once a year", () => {
  const later = at(`${LAST_CALENDAR_YEAR + 1}-03-02T12:00:00Z`);
  const feeds = [{ symbol: "TSLA", updatedAtSec: later / 1000 }];
  const r = decideChecks({}, readings({ feeds }), later, config);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /market calendar in src\/market-hours\.ts ends in/);
  assert.deepEqual(decideChecks(r.state, readings({ feeds }), later + HOUR, config).lines, []);
  assert.deepEqual(decideChecks({}, readings({ feeds }), at("2026-12-02T12:00:00Z"), config).lines, []);
});
