![Mistline: hidden exits for Stock Tokens. Sealed in your browser, opened only inside a NEAR TEE, re-checked onchain.](.github/banner.png)

# Mistline

[![Mistline Rh on HEY Research Lab](https://heyresearch.xyz/api/badge/mistlinedev-mistline-rh)](https://heyresearch.xyz/project/mistlinedev-mistline-rh?utm_source=badge&utm_medium=readme)

Private exit orders for Stock Tokens on Robinhood Chain. Your stop-loss, take-profit or trailing stop is sealed in your browser, opened only inside an attested NEAR TEE agent, and re-checked onchain when it fills. Nobody can hunt a level they cannot see.

- App: https://mistline.tech (Robinhood Chain mainnet), testnet at https://testnet.mistline.tech
- X: [@mistlinefi](https://x.com/mistlinefi)
- Status: guarded beta on Robinhood Chain mainnet (chain 4663) since 4 December 2026, with per order and open caps on every market. No professional audit yet.

`veilstop` is the codename used in package, crate and contract names.

## How an order works

1. **Your browser** encrypts the trigger (order kind, price, trail, slippage) with HPKE to a key that only the attested agent can derive through NEAR MPC confidential key derivation. Only a commitment goes onchain, and the tokens or USDG go into the escrow.
2. **The NEAR TEE agent** runs in an Intel TDX CVM on Phala Cloud. It registers with the agent contract by attestation, opens the sealed orders inside the enclave, and watches each market's Chainlink feed and Uniswap v3 pool.
3. **NEAR Chain Signatures** sign the fill. The agent contract only asks the MPC network for a signature for a valid, attested agent, so no server holds the executor key.
4. **The escrow contract** re-checks the commitment, the trigger against the feed, freshness, the pool band and slippage before it swaps. The agent cannot fill early or at a bad price.

A private copilot drafts orders from plain language through NEAR AI Cloud with end-to-end encryption, and the user signs what it drafts.

Order kinds: stop-loss, take-profit, OCO bracket, trailing stop (also with a floor), buy the dip and buy the breakout.

## NEAR pieces

| Piece | Where |
| --- | --- |
| Shade Agent contract (fork of `NearDeFi/shade-agent-template`) with Mistline's agent-gated signing and the order key | `near-agent-contract/` |
| Confidential key derivation for the order key (MPC domain 2) | `agent/src/`, `packages/shared/src/` |
| Chain Signatures (secp256k1) for every fill | `agent/src/`, `near-agent-contract/src/internal/chainsig.rs` |
| TEE agent image and app compose, attestation and measurement approval | `agent/`, `agent/scripts/deploy-tee.ts` |
| NEAR AI copilot with E2EE | `web/src/near-ai/`, `web/functions/api/near-ai/` |

## Mainnet deployment

Robinhood Chain mainnet (4663). Agent contract `mistline.near`, MPC contract `v1.signer`.

| Contract | Address |
| --- | --- |
| Escrow (owner changes wait a public 48 hour delay) | `0xe955a0997a20475318dF505AE782650a25F1C8BC` |
| Agent EVM address (Chain Signatures) | `0x3De6DB64D0d142507BFFB0a92c1AB362672b4fbc` |

Markets: TSLA, NVDA, AMZN, AMD and PLTR, each on its Chainlink feed and a USDG pool. Launch caps: buy orders up to 1,000 USDG each and 10,000 USDG open per market, sell orders capped per market (TSLA 2 per order, 25 open). Full addresses, caps and the approved TEE measurements are in `deployments/robinhood-mainnet.json`.

`mistline.near` has no access keys, so its code changes only through the contract's owner-gated `update_contract`, and every change shows on chain. Deployed code hash: `ATHLjTCVjvGura1YT1bUMdjyobDyMkXcNHnErNLZHQPF`.

## Testnet deployment

Robinhood Chain testnet (46630), still open at https://testnet.mistline.tech. Agent contract `veilstop-agent-tee-fe2d65.testnet`, MPC contract `v1.signer-prod.testnet`, escrow `0x6fec7a7e0C5f8d3827fA21Bf556792A7C7e4e2A8`. Markets TSLA, AMZN, PLTR and AMD on testnet feeds that mirror the mainnet Chainlink feeds. Addresses in `deployments/robinhood-testnet.json`.

The `/verify` page of each app shows the approved code, the registered agents and their liveness, the owner changes and every fill.

## Verify it yourself

- **Agent contract code.** `bash near-agent-contract/scripts/build-reproducible.sh <commit>` builds the wasm in a pinned image and prints its NEAR `code_hash`, which must equal the deployed account's code hash (`ATHLjTCVjvGura1YT1bUMdjyobDyMkXcNHnErNLZHQPF` on `mistline.near`).
- **TEE measurements.** `cd agent && npm run measurements` downloads the dstack OS image, checks its hashes, builds `dstack-mr` from source and recomputes MRTD and RTMR0 to 2, then compares them with the set the agent contract approved. The app compose whose hash is approved is in `agent/app-compose.tee.raw.json`.
- **Order key.** The MPC network's CKD public key is pinned in the measured compose, and the agent refuses to boot when the NEAR RPCs disagree with it, so a lying RPC cannot plant an order key.
- **Uploads.** Sealed triggers go through a Pages Function (`web/functions/api/envelopes.js`) with per network and per owner limits in the database (`supabase/migrations/`). The browser holds no database key.

## Repository

| Path | What |
| --- | --- |
| `contracts/` | `VeilstopEscrow` (Foundry): commitments, caps, timelocked owner changes, trailing peak rules |
| `near-agent-contract/` | NEAR agent contract (Rust) |
| `agent/` | TEE agent: order book scan, decisions, feed history, execution |
| `packages/shared/` | Commitment encoding, HPKE envelopes, ABI, deployment parsing |
| `web/` | Next.js static app on Cloudflare Pages with Pages Functions |
| `ops/` | Deploy, price mirror and operator scripts |
| `deployments/` | Mainnet and testnet addresses the agent and the app read |

## Build and test

Node 22.18 or newer, Foundry, Rust with `cargo-near` for the NEAR contract.

```bash
npm ci
cd contracts && forge build && forge test --no-match-path "test/fork/*"
cd ../agent && npm test
cd ../packages/shared && npm test
cd ../../ops && npm test
cd ../web && npm test && npm run build
cd ../near-agent-contract && cargo test
```

The fork tests in `contracts/test/fork/` read a Robinhood Chain RPC from `contracts/.env`.

## Security

Guarded mainnet beta with no professional audit, so the caps stay low until one is done. The escrow owner can pause, disable a market and set caps at once. Changing a market's feed or pool, or the agent, waits a public delay so users can cancel first. `contracts/README.md` lists every check the escrow makes. Report issues by DM to [@mistlinefi](https://x.com/mistlinefi) and never post a trigger price.

## License

MIT, see `LICENSE`. `near-agent-contract/` is a fork of `NearDeFi/shade-agent-template` and stays under Apache-2.0 (its own `LICENSE` and `NOTICE.txt`).
