# Veilstop contracts

`VeilstopEscrow` holds Stock Tokens for private stop-loss, take-profit, trailing stop and OCO bracket orders, and USDG for buy orders (dip and breakout), on Robinhood Chain. The trigger price, order kind and slippage stay behind a commitment until the agent executes. On execution the contract itself checks everything the agent claims, so the agent cannot fill early or at a bad price.

## How an order works

1. The owner picks the private parameters (kind, trigger price in feed units, slippage bps) and a random 32-byte salt, then computes the commitment with `computeCommitment(owner, token, amount, expiry, params, salt)`. The commitment binds a domain tag, the chain ID, the escrow, the owner, the token, the amount and the expiry, so a copied commitment is useless.
2. `createOrder(token, amount, commitment, expiry)` pulls the tokens into escrow. `createBracket(token, amount, commitmentA, commitmentB, expiry)` escrows one deposit behind two legs (OCO). `createBuyOrder(token, usdgAmount, commitment, expiry)` escrows USDG. Nothing about the trigger is stored or emitted. The order stores the market's slippage limit at creation (`maxSlippageBps`), and the feed and its latest round (`startFeed`, `startRound`) that anchor a trailing stop's peak.
3. The agent calls `execute(orderId, params, salt)`, or `executeTrailing(orderId, params, salt, peakRoundId)` for a trailing stop. The contract reverts unless all of these hold:
   - the caller is the agent and the contract is not paused
   - the order is open and not expired
   - the revealed params and salt hash to one of the order's commitments, and the kind belongs to the order's side (sell kinds on sell orders, buy kinds on buy orders)
   - the market is enabled and the slippage is within the limit stored with the order
   - the Chainlink answer is positive, not in the future, not older than `maxStaleness`, and the token's `oraclePaused()` is false (when the market checks it)
   - the trigger holds on the Chainlink price (stop-loss and buy limit at or below, take-profit and buy stop at or above), or for a trailing stop the price is `trailBps` or more below the price of `peakRoundId`, a round published since the order was created: in the phase of `startRound` a round whose id is at least `startRound`, in a later Chainlink phase or on a feed the market moved to a round published after the creation second, never a round of an earlier phase
   - the pinned Uniswap v3 pool's spot price is within `maxDeviationBps` of the feed
   - the swap spends exactly the escrowed amount and the owner receives at least `minOut` (`minOutFor` for sells, `minOutForBuy` for buys), computed from the Chainlink price and the slippage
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
- Testnet values per market are in the `MARKETS` table of `ops/scripts/deploy-testnet.ts`, sized to each testnet pool.

## Owner changes

- `setMarket` configures a token that has no market yet and enables it at once (no order can exist before it). It reverts with `MarketAlreadySet` for an existing market.
- A new feed, pool or limits for an existing market (`queueMarket`, `applyMarket`, `cancelMarketChange`) and a new agent (`queueAgent`, `applyAgent`, `cancelAgentChange`) wait `changeDelay`, a constructor argument of at most 30 days that cannot change (48 hours planned for mainnet, 600 seconds on testnet). A queued change lapses `CHANGE_GRACE_PERIOD` (7 days) after it becomes ready. Queueing again replaces the queued change and restarts the wait. `getPendingMarket` and `getPendingAgent` show what is queued.
- Instant: `pause` and `unpause`, `disableMarket`, `enableMarket` (turns a disabled market back on with the configuration it already had, a queued change stays queued) and `setCaps`. None of them can bring a new price source.

## Trust model

- The agent can only execute orders whose conditions the contract confirms. It can delay or skip an execution, and the owner can always cancel.
- The owner of the contract sets the agent, the feed and pool of each market and the limits, and can pause. A new agent, feed or pool waits the change delay, so users can cancel before it applies. Once applied, a feed or pool the owner chose decides the fill price of open orders, and an owner who also controlled the agent and knew an order's parameters could route a fill through it, so the owner key should be a multisig before real funds arrive.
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
- `test/VeilstopTrailing.t.sol`, `test/VeilstopPeakRound.t.sol`, `test/VeilstopBuy.t.sol` and `test/VeilstopTimelock.t.sol`: trailing stops and their peak rules, buy orders, and the owner change queue.
- `test/audit/AuditFable.t.sol` and `test/audit/AuditFableV6.t.sol`: the reviews' proofs of concept (F-01 and F-03 of 2026-11-30, V6-01 and V6-04 of 2026-12-02), now regression tests for the fixes, plus multi-market checks.
- `test/fork/VeilstopEscrowFork.t.sol`: the real TSLA token, Chainlink feed and Uniswap v3 USDG pool on mainnet. Skipped without `ROBINHOOD_MAINNET_RPC`.
