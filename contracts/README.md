# Veilstop contracts

`VeilstopEscrow` holds Stock Tokens for private stop-loss, take-profit and OCO bracket orders on Robinhood Chain. The trigger price, order kind and slippage stay behind a commitment until the agent executes. On execution the contract itself checks everything the agent claims, so the agent cannot fill early or at a bad price.

## How an order works

1. The owner picks the private parameters (kind, trigger price in feed units, slippage bps) and a random 32-byte salt, then computes the commitment with `computeCommitment(owner, token, amount, expiry, params, salt)`. The commitment binds a domain tag, the chain ID, the escrow, the owner, the token, the amount and the expiry, so a copied commitment is useless.
2. `createOrder(token, amount, commitment, expiry)` pulls the tokens into escrow. `createBracket(token, amount, commitmentA, commitmentB, expiry)` escrows one deposit behind two legs (OCO). Nothing about the trigger is stored or emitted.
3. The agent calls `execute(orderId, params, salt)`. The contract reverts unless all of these hold:
   - the caller is the agent and the contract is not paused
   - the order is open and not expired
   - the revealed params and salt hash to one of the order's commitments
   - the market is enabled and the slippage is within the market cap
   - the Chainlink answer is positive, not in the future, not older than `maxStaleness`, and the token's `oraclePaused()` is false (when the market checks it)
   - the trigger holds on the Chainlink price (stop-loss at or below, take-profit at or above)
   - the pinned Uniswap v3 pool's spot price is within `maxDeviationBps` of the feed
   - the swap sells exactly the escrowed amount and the owner receives at least `minOut`, computed from the Chainlink price and the slippage
4. Proceeds go straight to the owner. `OrderExecuted` reveals the parameters, the salt and the prices used.
5. `cancelOrder(orderId)` returns the tokens to the owner at any time before execution, including while paused, after expiry or with the market disabled.
6. `closeExpired(orderId)` can be called by anyone once the order has expired. It returns the escrowed asset to the order's owner (never to the caller), frees the order's room under the open cap, works while paused and with the market disabled, and emits `OrderCancelled` (with the owner) plus `ExpiredOrderClosed(orderId, by)`. The status becomes `Cancelled`, as on a cancel.

## Exposure caps

The owner sets the limits of each market with `setCaps(token, sell, buy)`. Each side is a `SideCaps {maxOrder, maxOpen, minOrder}` in the asset that side escrows: Stock Token base units for sell orders, USDG base units for buy orders. `getCaps(token)` returns both sides and the escrowed totals `openSell` and `openBuy`.

- A new market takes no orders until `setCaps` is called. A side with `maxOrder` and `maxOpen` at zero is closed.
- An order reverts with `OrderTooLarge` above `maxOrder`, with `OrderTooSmall` below `minOrder`, and with `CapReached` when it would lift the side's open total above `maxOpen`. All three bounds are inclusive and the maximum is checked first.
- `minOrder` makes every order cost real capital, so dust orders cannot buy agent fills for nothing (audit F-01). Zero allows any amount above zero.
- `setCaps` reverts with `InvalidCaps` when `maxOrder` is above `maxOpen`, or when an open side (`maxOpen` above zero) has `minOrder` above `maxOrder`.
- Expired orders count against `maxOpen` until they are cancelled or closed with `closeExpired` (audit F-03).
- Caps never block a cancel, a `closeExpired` or an execution, and changing them only affects new orders.
- An order executes while `block.timestamp <= expiry` and can be closed with `closeExpired` once `block.timestamp > expiry`, so at any second it is either executable or closable.
- Testnet values (`ops/scripts/deploy-testnet.ts`): sell 0.01 to 5 TSLA per order and 50 open, buy 5 to 2,000 USDG per order and 20,000 open.

## Trust model

- The agent can only execute orders whose conditions the contract confirms. It can delay or skip an execution, and the owner can always cancel.
- The owner of the contract sets the agent, the feed and pool of each market and the limits, and can pause. There is no timelock. An owner who also controlled the agent and knew an order's parameters could route a fill through a pool or feed of its choosing, so the owner key should be a multisig before real funds arrive.
- Prices assume USDG trades at one dollar.

## Units

- Stock Tokens have 18 decimals. Robinhood Chain equity feeds have 8 decimals and price one token (the underlying share times `uiMultiplier`). USDG has 6 decimals.
- `priceScale = 10 ** (tokenDecimals + feedDecimals - usdgDecimals)`, which is `1e20` for every Stock Token market.
- Example: selling 1 TSLA at a feed price of 388.00 with 100 bps slippage gives `minOut` 384.12 USDG. On a 10 TSLA order that slippage is about $39 of room below the Chainlink value, and the 0.30% pool fee uses about $12 of it.

## Commands

```bash
bash install-deps.sh                     # clones pinned forge-std, OpenZeppelin and Uniswap v3-core (test only) into lib/
forge build                              # full build, also compiles the test-only Uniswap v3 factory
forge test                               # unit tests on local Uniswap v3 pools, fork tests skipped
FOUNDRY_FUZZ_RUNS=5000 forge test        # deep fuzz
ROBINHOOD_MAINNET_RPC=https://rpc.mainnet.chain.robinhood.com forge test --match-path "test/fork/*" -vv
forge test --gas-report
slither .                                # settings in slither.config.json
```

Run a full `forge build` before any filtered run (`--match-test`, `--match-path`). A filtered run only compiles the files the matched tests import, and the unit tests load the Uniswap v3 factory artifact from `out/` by path.

Set `ROBINHOOD_FORK_BLOCK` to pin the fork block. The public RPC is rate limited and may not serve old blocks.

## Tests

- `test/VeilstopEscrow.t.sol`: unit and fuzz tests. Pools are real Uniswap v3 pools deployed locally from `v3-core`, with the Stock Token as token0 in one market and token1 in another. Feeds and tokens are mocks.
- `test/VeilstopCaps.t.sol` and `test/VeilstopMinOrderAndExpiry.t.sol`: caps, the minimum order size and `closeExpired`, with fuzz runs that tie the open totals to the open orders and the escrow's balances.
- `test/audit/AuditFable.t.sol`: the external review's proofs of concept for F-01 and F-03, now regression tests for the fixes.
- `test/fork/VeilstopEscrowFork.t.sol`: the real TSLA token, Chainlink feed and Uniswap v3 USDG pool on mainnet. Skipped without `ROBINHOOD_MAINNET_RPC`.
