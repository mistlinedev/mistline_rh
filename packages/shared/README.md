# @veilstop/shared

One source for the order format used by the web app and the agent.

- `order.ts`: `OrderParams`, `computeCommitment` (identical to `VeilstopEscrow.computeCommitment`), `randomSalt`, `minOutFor`, `triggerMet`.
- `encryption.ts`: HPKE (RFC 9180, X25519, HKDF-SHA256, ChaCha20-Poly1305). `sealOrder` runs in the browser, `openOrder` runs in the agent and only returns params that hash to the onchain commitment. Associated data binds each ciphertext to its chain, escrow, owner and commitment. `deriveOrderKeyPair` turns the agent's CKD secret into the order key.
- `chains.ts`: Robinhood Chain testnet (46630) and mainnet (4663) for viem, plus verified mainnet addresses.

```bash
npm test             # node test runner with type stripping
npm run typecheck
npm run gen:vectors  # rewrites test/fixtures/commitment-vectors.json
```

`contracts/test/VeilstopCommitmentVectors.t.sol` reads the same fixture and checks the Solidity hashes, so the TypeScript and Solidity commitments cannot drift apart silently.
