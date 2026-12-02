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

## Layout on the VPS

```
~/mistline-agent-watch/
  scripts/agent-watch.ts    copy of ops/scripts/agent-watch.ts
  src/agent-watch.ts        copy of ops/src/agent-watch.ts
  deployment.json           copy of deployments/robinhood-testnet.json
  package.json              {"type": "module"}
  .env                      TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, DEPLOYMENT_FILE=deployment.json (mode 600),
                            optional STATUS_URL and STALE_TICK_SECONDS (see above)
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
