// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice The Uniswap v3 pool functions the operator calls.
interface IUniswapV3PoolOperable {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256 amount0, uint256 amount1);
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

/// @title TestnetPoolOperator
/// @notice Adds liquidity to and moves the price of the Veilstop testnet Uniswap v3 pool.
/// @dev Testnet only. Robinhood Chain testnet has no official Uniswap v3, so Veilstop runs its own
/// factory and pool. Tokens owed in callbacks are pulled from the owner, who approves this contract
/// first. Positions belong to this contract and are never withdrawn, which is fine for test funds.
contract TestnetPoolOperator is Ownable {
    using SafeERC20 for IERC20;

    /// @dev Pool of the call in progress, the only accepted callback sender.
    address private transient _activePool;
    /// @dev Spending caps of the call in progress.
    uint256 private transient _max0;
    uint256 private transient _max1;

    /// @notice Emitted when liquidity is added.
    event LiquidityAdded(address indexed pool, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 amount0, uint256 amount1);
    /// @notice Emitted when the pool price is moved.
    event PriceMoved(address indexed pool, uint160 fromSqrtPriceX96, uint160 toSqrtPriceX96, int256 amount0, int256 amount1);

    error UnexpectedCallback();
    error OverCap(uint256 owed, uint256 cap);

    /// @notice Deploys the operator.
    /// @param initialOwner Account that funds and controls the operator.
    constructor(address initialOwner) Ownable(initialOwner) {}

    /// @notice Adds liquidity in a tick range, paying from the owner's balance.
    /// @param pool Target pool.
    /// @param tickLower Lower tick, a multiple of the pool tick spacing.
    /// @param tickUpper Upper tick, a multiple of the pool tick spacing.
    /// @param liquidity Liquidity to add.
    /// @param max0 Most token0 the owner pays.
    /// @param max1 Most token1 the owner pays.
    /// @return amount0 Token0 paid.
    /// @return amount1 Token1 paid.
    function addLiquidity(
        IUniswapV3PoolOperable pool,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 max0,
        uint256 max1
    ) external onlyOwner returns (uint256 amount0, uint256 amount1) {
        _begin(address(pool), max0, max1);
        (amount0, amount1) = pool.mint(address(this), tickLower, tickUpper, liquidity, "");
        _activePool = address(0);
        emit LiquidityAdded(address(pool), tickLower, tickUpper, liquidity, amount0, amount1);
    }

    /// @notice Swaps until the pool price reaches `targetSqrtPriceX96` or `maxIn` runs out.
    /// @dev Output goes to the owner. A target equal to the current price does nothing.
    /// @param pool Target pool.
    /// @param targetSqrtPriceX96 Price to move to.
    /// @param maxIn Most input token the owner pays.
    /// @return amount0 Token0 delta of the pool.
    /// @return amount1 Token1 delta of the pool.
    function moveTo(IUniswapV3PoolOperable pool, uint160 targetSqrtPriceX96, uint256 maxIn)
        external
        onlyOwner
        returns (int256 amount0, int256 amount1)
    {
        (uint160 current,,,,,,) = pool.slot0();
        if (current == targetSqrtPriceX96 || maxIn == 0) return (0, 0);
        bool zeroForOne = targetSqrtPriceX96 < current;
        _begin(address(pool), zeroForOne ? maxIn : 0, zeroForOne ? 0 : maxIn);
        // casting to 'int256' is safe because maxIn is capped by the owner's token balance
        // forge-lint: disable-next-line(unsafe-typecast)
        (amount0, amount1) = pool.swap(owner(), zeroForOne, int256(maxIn), targetSqrtPriceX96, "");
        _activePool = address(0);
        emit PriceMoved(address(pool), current, targetSqrtPriceX96, amount0, amount1);
    }

    /// @notice Uniswap v3 mint callback. Pays the pool from the owner.
    /// @param amount0Owed Token0 owed.
    /// @param amount1Owed Token1 owed.
    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        _pay(amount0Owed, amount1Owed);
    }

    /// @notice Uniswap v3 swap callback. Pays the pool from the owner.
    /// @param amount0Delta Token0 delta of the pool.
    /// @param amount1Delta Token1 delta of the pool.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        // casting to 'uint256' is safe because each value is checked positive first
        // forge-lint: disable-next-line(unsafe-typecast)
        _pay(amount0Delta > 0 ? uint256(amount0Delta) : 0, amount1Delta > 0 ? uint256(amount1Delta) : 0);
    }

    function _begin(address pool, uint256 max0, uint256 max1) internal {
        _activePool = pool;
        _max0 = max0;
        _max1 = max1;
    }

    function _pay(uint256 owed0, uint256 owed1) internal {
        address pool = _activePool;
        if (pool == address(0) || msg.sender != pool) revert UnexpectedCallback();
        if (owed0 > _max0) revert OverCap(owed0, _max0);
        if (owed1 > _max1) revert OverCap(owed1, _max1);
        address payer = owner();
        if (owed0 > 0) IERC20(IUniswapV3PoolOperable(pool).token0()).safeTransferFrom(payer, pool, owed0);
        if (owed1 > 0) IERC20(IUniswapV3PoolOperable(pool).token1()).safeTransferFrom(payer, pool, owed1);
    }
}
