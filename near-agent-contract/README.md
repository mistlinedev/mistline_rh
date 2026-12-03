# Veilstop agent contract (NEAR)

Forked from the reference agent contract in [`NearDeFi/shade-agent-template`](https://github.com/NearDeFi/shade-agent-template) (Apache-2.0, see `LICENSE` and `NOTICE.txt`). The registration, attestation, measurement, PPID and owner logic is unchanged. Veilstop replaces the template's open `request_signature` with the agent-gated functions in `src/veilstop.rs`.

## What Veilstop adds

| Method | Caller | Purpose |
| --- | --- | --- |
| `request_signature(payload)` | valid agent | ECDSA signature from the MPC network for a 32-byte hash (hex, no `0x`). Path fixed to `veilstop-robinhood-1`, so the agent can only sign with one EVM address. Capped at 120 signatures per hour. Only the hash reaches NEAR, never order parameters. |
| `request_order_key(pk1, pk2)` | valid agent | Confidential key derivation (MPC domain 2, path `veilstop/order-key/v1`). The secret depends only on this contract account and the path, so every approved agent build gets the same order key, across reboots and upgrades. The response is encrypted to the agent's ephemeral BLS12-381 key. |
| `set_order_public_key(public_key)` | valid agent | Publishes the X25519 key browsers encrypt orders to. Set once. The same value again is a no-op, a different value is rejected. |
| `get_order_public_key()` | anyone | The order public key, or null. |
| `get_signature_budget()` | anyone | Signatures used in the current hour and the cap. |

"Valid agent" is the template's `require_valid_agent`: registered, attestation not expired, measurements and PPID still approved. An invalid agent is removed and the call fails.

## Trust model

- Anyone who can act as this contract account can request the order secret. Before mainnet the contract account must hold no access keys (upgrades only through the owner's update method), and the owner should be a multisig.
- The contract cannot see what it signs. The escrow on Robinhood Chain re-checks every order condition, the agent's EVM address only holds gas money, and the hourly cap bounds the damage of a misbehaving agent.
- Local mode (`requires_tee: false`) accepts whitelisted accounts with mock measurements. It is for development only and proves nothing about the code that runs.

## Build and test

`cargo near` and a C toolchain for wasm are not needed on the host. Builds run in the NEAR builder image:

```bash
docker run --rm -v "$PWD:/workspace" -v veilstop-cargo-registry:/usr/local/cargo/registry \
  -v veilstop-target:/target -e CARGO_TARGET_DIR=/target -w /workspace pivortex/near-builder:latest \
  bash -c "cargo near build non-reproducible-wasm --no-abi && cp /target/near/veilstop_agent_contract.wasm build/ && cargo test"
```

`cargo test` runs the unit tests (`src/internal/unit_tests.rs`, `src/internal/veilstop_tests.rs`) and the sandbox integration tests in `tests/`, which load `build/veilstop_agent_contract.wasm`. Run the sandbox tests with `cargo test --no-fail-fast --tests -- --test-threads=1`: parallel sandboxes flake. `test_update_contract_from_v1` upgrades the code deployed before order key versions (`tests/contracts/veilstop_v1.wasm`, the same bytes as the testnet contract) through `update_contract` and `migrate`: the published key becomes version 1, the agent stays registered, and the owner rotates to version 2. `update_contract` takes the gas for `migrate` in its first 8 bytes; 20 TGas is enough, and asking for more than the transaction carries fails with "Exceeded the prepaid gas".

Order key versions (audit F-08): `rotate_order_key` (owner only) starts version n + 1 on path `veilstop/order-key/v<n+1>`. Browsers seal to the current version and name it in the envelope (`kv`), the agent keeps every older version to open orders sealed before, and `npm run sync` refuses until the deployment file pins the new version and key. Rotate whenever a measurement is removed for a security reason.

## Reproducible build

`bash near-agent-contract/scripts/build-reproducible.sh [revision]` builds the committed source of one revision (`git archive`, never the working tree) in the pinned image `sourcescan/cargo-near:0.19.0-rust-1.86.0@sha256:772638e3…` with `cargo near build non-reproducible-wasm --locked --no-abi`, the same command as `[package.metadata.near.reproducible_build]` in `Cargo.toml`. It prints the sha256 and the bs58 form NEAR shows as `code_hash` in `view_account`. Two builds in fresh containers give the same bytes.

| Source revision of `near-agent-contract/` | Bytes | sha256 | code_hash |
| --- | --- | --- | --- |
| `5e43bd2` (order key versions, audit F-08) | 774,068 | `970934bb3cb861b5f145dabd65a5236f3acbd050baba33bfe156bfe461796df5` | `BAahqro5ChMvRpSMCtRSAhYK5Q4WZND8NjYmR2H9tdd6` |

The `pivortex/near-builder` image above is for development and gives different bytes. Deploy only the reproducible build.

## Deploy (testnet, local mode)

From `agent/`: `npm run deploy:contract` creates the owner and contract accounts through the testnet helper, deploys `build/veilstop_agent_contract.wasm`, initialises local mode and approves the mock measurements. Then `npm run whitelist` and `npm run dev`.
