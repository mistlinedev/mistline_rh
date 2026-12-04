# Testnet price mirror on the VPS

`scripts/mirror-price.ts` runs every 5 minutes as a systemd user timer on the VPS (`ssh vps`, user `ubuntu`, linger on). It copies the mainnet Chainlink TSLA answer to the testnet feed when mainnet has a fresh new round, and moves the testnet pool back to the feed price when the gap is above 1 percent. When mainnet is stale (nights, weekends, holidays) it pushes nothing, so the testnet feed goes stale too and orders wait as they would on mainnet.

## Key and roles

- Mirror key `0x9A42FB4a89E20943cE5f71a20e2aF920DC633654`, generated on the VPS. Its private key lives only in `~/mistline-mirror/.env` (mode 600).
- It is the testnet feed's `updater` and the owner of the `TestnetPoolOperator`. It is not the escrow owner and not the feed owner: the deployer keeps both, and can still `setAnswer` as feed owner, `setUpdater` to revoke the mirror, and get the operator back only through the mirror key's `transferOwnership`.
- Funded on 2026-11-27 with 0.001 testnet ETH, 1,000,000 testnet USDG and 5 testnet TSLA, and it approved the operator for both tokens (`--setup`). Each run logs its ETH balance and warns under 0.0002 ETH.

## Layout on the VPS

```
~/mistline-mirror/
  scripts/mirror-price.ts   copy of ops/scripts/mirror-price.ts
  src/mirror.ts             copy of ops/src/mirror.ts
  src/pool-math.ts          copy of ops/src/pool-math.ts
  deployment.json           copy of deployments/robinhood-testnet.json
  package.json              {"type": "module", viem 2.58.0}
  .env                      MIRROR_PRIVATE_KEY, DEPLOYMENT_FILE
~/.config/systemd/user/mistline-mirror.{service,timer}   copies in this folder
```

## Commands

```bash
ssh vps 'journalctl --user -u mistline-mirror.service -n 20 --no-pager -o cat'   # recent runs, one JSON line each
ssh vps 'systemctl --user list-timers --no-pager | grep mistline'                # next run
ssh vps 'systemctl --user stop mistline-mirror.timer'                            # pause, e.g. for a manual price test
ssh vps 'systemctl --user start mistline-mirror.timer'                           # resume
```

Update after a code change: copy the three files with `scp` into the layout above. Nothing needs a build.

# Agent watch on the VPS

`scripts/agent-watch.ts` reads `get_agents` from the NEAR agent contract every 5 minutes (a public view call, no key) and sends a Telegram message only on a change: the agent goes offline, comes back, its last attestation is 12 hours from running out, or three reads in a row fail. An entry counts only when the contract reports its `validity` as `Valid` and its `valid_until_ms` is in the future. Run it only while the agent should be up (the public testnet week), so a stopped CVM does not alert by design the rest of the time. Logic and tests: `src/agent-watch.ts`, `test/agent-watch.test.ts`.

A listed entry does not prove the agent runs: the contract checks an agent only when that agent calls it, so a dead CVM stays listed as Valid until its attestation runs out (audit F-05). Set `STATUS_URL` to the CVM's public `/status` (`https://<app_id>-3140.<gateway base domain>/status`, the app id is `agentTee.phala.appId` in the deployment file, a bare host gets `/status` added) and each run also fetches it with a 10 second timeout. The agent then counts as offline when that fetch fails twice in a row, or when the trigger loop's `lastTickAt` is older than `STALE_TICK_SECONDS` (default 180), or when `/status` reports no tick at all once `startedAt` is that old. A new `lastError` from the trigger loop is sent once, without marking the agent offline. Offline needs one source that says so, online needs both. Without `STATUS_URL` only `get_agents` decides, as before. The JSON log line adds `validAgents`, `live` (`ok`, `down`, `unsure` after one failed fetch, `off` without a URL), `tickAgeSec`, `staleTickSec`, `statusFailures` and `lastError`.

Feed history (audit V6-02): an agent from image `193f58c` on reports `triggerLoop.historyLoading` on `/status`, the number of open orders whose market round history does not reach back to their creation yet. It counts every open order alike, whatever its legs, so it says nothing about which orders are trailing stops. When it stays above zero for `HISTORY_LOADING_MINUTES` (default 10) the watch sends one message, and one more when it is back to zero. A failed fetch or an older agent without the field changes nothing. A fresh agent loads 2,000 rounds per 5 second tick, so a normal load after a restart never reaches the threshold.

Balances and feeds (logic in `src/watch-checks.ts`, calendar in `src/market-hours.ts`). Each check sends one message when it goes bad and one when it recovers. A failed read changes nothing, and three runs in a row with no Robinhood Chain read at all send one message, because the checks are then blind.

- The agent's ETH: `eth_getBalance` of `AGENT_EVM_ADDRESS` (default the deployment's `agent`) on `ROBINHOOD_RPC_URL` (default the public RPC of the deployment's chain), alert below `AGENT_MIN_ETH` (default 0.001, about 150 fills at the mainnet gas price of 2026-12-02). The watch stops with an error before reading anything when the deployment has markets or an agent address but its chain id has no known public RPC and `ROBINHOOD_RPC_URL` is unset, so these checks are never off without a word.
- The NEAR sponsor: `view_account` of `SPONSOR_ACCOUNT_ID` (off when unset), the balance less what its storage locks, alert below `SPONSOR_MIN_NEAR` (default 3, two agent boots at 1.5 NEAR).
- Feed staleness: `latestRoundData` of every market's feed in the deployment file. Stock feeds print on a 0.5 percent move and stop outside the session, so the watch counts only market time since the last round: the regular session 09:30 to 16:00 ET on NYSE trading days (13:00 on early close days), or 04:00 to 20:00 ET with `FEED_HOURS=extended`. A feed is stale once that time is above `FEED_STALE_MINUTES` (default 420, one whole session plus a margin, or per market). The mainnet launch feeds went at most 1.4 (AMD) to 5.5 (AMZN) hours of regular session time without a round over their last 600 rounds (read 2026-12-02), AAPL up to 6.4, which leaves 420 a thin margin for AAPL. Set `FEED_STALE_MINUTES=420,AAPL=600` in `.env`, 10 hours for AAPL and 7 for the rest. On testnet the feeds follow the price mirror, so this also catches a stopped mirror. The holiday list ends in 2027, the watch says so once a year after that.

The log line adds `historyLoading`, `loadingSince`, `agentEth`, `sponsorNear`, `feedAgeMin` (wall clock minutes per market) and `staleFeeds`.

## Layout on the VPS

```
~/mistline-agent-watch/
  scripts/agent-watch.ts    copy of ops/scripts/agent-watch.ts
  src/agent-watch.ts        copy of ops/src/agent-watch.ts
  src/watch-checks.ts       copy of ops/src/watch-checks.ts
  src/market-hours.ts       copy of ops/src/market-hours.ts
  src/near-network.ts       copy of packages/shared/src/near-network.ts (not of ops/src/near-network.ts,
                            which only re-exports it). The NEAR RPCs follow agentTee.network in deployment.json
  deployment.json           copy of deployments/robinhood-testnet.json
  package.json              {"type": "module"}
  .env                      TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, DEPLOYMENT_FILE=deployment.json (mode 600),
                            optional STATUS_URL, STALE_TICK_SECONDS, HISTORY_LOADING_MINUTES,
                            SPONSOR_ACCOUNT_ID, SPONSOR_MIN_NEAR, AGENT_MIN_ETH, FEED_STALE_MINUTES=420,AAPL=600,
                            FEED_HOURS, ROBINHOOD_RPC_URL, NEAR_RPC_URL (see above)
~/.config/systemd/user/mistline-agent-watch.{service,timer}   copies in this folder
```

The token in `.env` is a Telegram bot token from @BotFather, copied without printing it. The state (last status, failure counts, last alerted trigger loop error) lives in `~/.local/state/mistline-agent-watch.json`. An older state file still loads. `STATUS_URL` changes with every new CVM (new app id), so update it in `.env` after `npm run tee -- phala`.

## Commands

```bash
ssh vps 'systemctl --user enable --now mistline-agent-watch.timer'     # start of the public testnet week, after the CVM is up
ssh vps 'systemctl --user disable --now mistline-agent-watch.timer'    # when the CVM is deleted
ssh vps 'journalctl --user -u mistline-agent-watch.service -n 20 --no-pager -o cat'   # recent runs, one JSON line each
ssh vps 'cd ~/mistline-agent-watch && node --experimental-strip-types --no-warnings scripts/agent-watch.ts --dry'   # decide and print, sends nothing
```

# Envelope prune on the VPS

`scripts/prune-envelopes.ts` runs every 6 hours (audit F-12). It reads the envelope rows on the deployment's escrow that are older than the grace period (`MIN_AGE_HOURS`, default 24), then every order's two commitments through `getOrder`, and deletes the rows whose commitment no order uses. The browser uploads seconds before `createOrder` and a reseal always makes a new commitment, so such a row can never be used. Logic and tests: `src/envelope-prune.ts`, `test/envelope-prune.test.ts`, and the database side in `supabase/tests/envelopes.db.test.ts`.

Safety: rows are read before the chain, so an order created during the run is seen. The run stops without deleting when the RPC serves another chain than the deployment, when an order read comes back short, or when more than 500 rows would go (`--max-delete <n>`, `--force` to proceed after a look). The database refuses to delete a row younger than one hour whatever the script asks, and the prune token can only list ids and commitments and delete, never read a ciphertext or insert. `--foreign` also judges rows older than a day on the same chain under escrows the deployment file does not name (current and every `escrowV<n>` are kept as they are). Each such escrow is read on chain first: no code at the address means no orders, so its old rows go. An escrow with code has its `nextOrderId` and `getOrder` commitments read and only rows no order uses go. An escrow with code whose orders cannot be read stops the run before anything is deleted. Foreign rows count toward the 500 limit. Rows on other chains are never touched. `--dry` decides and prints, deletes nothing, and with `--foreign` its JSON line lists every affected escrow with its decision (`no_code` or `checked`, orders, junk).

## Layout on the VPS

```
~/mistline-envelope-prune/
  scripts/prune-envelopes.ts   copy of ops/scripts/prune-envelopes.ts
  src/envelope-prune.ts        copy of ops/src/envelope-prune.ts
  deployment.json              copy of deployments/robinhood-testnet.json (or the mainnet file)
  package.json                 {"type": "module", viem 2.58.0}
  .env                         SUPABASE_URL, SUPABASE_ANON_KEY, ENVELOPE_PRUNE_TOKEN, DEPLOYMENT_FILE=deployment.json (mode 600),
                               optional RPC_URL and MIN_AGE_HOURS
~/.config/systemd/user/mistline-envelope-prune.{service,timer}   copies in this folder
```

The prune token is its own random value, not the edge token the Pages Functions hold. Only its SHA-256 digest goes into the database.

## Commands

```bash
cd ~/mistline-envelope-prune && node --experimental-strip-types --no-warnings scripts/prune-envelopes.ts --dry   # first run, prints counts only
systemctl --user enable --now mistline-envelope-prune.timer
journalctl --user -u mistline-envelope-prune.service -n 20 --no-pager -o cat   # one JSON line per run
```
