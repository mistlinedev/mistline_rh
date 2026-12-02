// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IUniswapV3Pool} from "v3-core/interfaces/IUniswapV3Pool.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @notice Adds liquidity to and moves the price of real Uniswap v3 pools in tests.
/// Tokens owed to the pool are minted on demand, so every pool token must be a test mock.
contract PoolHelper {
    int24 internal constant MAX_TICK = 887272;
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// @notice Adds full-range liquidity.
    function addFullRange(IUniswapV3Pool pool, uint128 liquidity) external {
        int24 spacing = pool.tickSpacing();
        int24 upper = (MAX_TICK / spacing) * spacing;
        pool.mint(address(this), -upper, upper, liquidity, "");
    }

    /// @notice Swaps until the pool reaches `targetSqrtPriceX96`.
    function moveTo(IUniswapV3Pool pool, uint160 targetSqrtPriceX96) external {
        (uint160 current,,,,,,) = pool.slot0();
        if (current == targetSqrtPriceX96) return;
        bool zeroForOne = targetSqrtPriceX96 < current;
        pool.swap(address(this), zeroForOne, 1e36, targetSqrtPriceX96, "");
    }

    /// @notice Uniswap v3 mint callback.
    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external {
        IUniswapV3Pool pool = IUniswapV3Pool(msg.sender);
        if (amount0Owed > 0) IMintable(pool.token0()).mint(msg.sender, amount0Owed);
        if (amount1Owed > 0) IMintable(pool.token1()).mint(msg.sender, amount1Owed);
    }

    /// @notice Uniswap v3 swap callback.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        IUniswapV3Pool pool = IUniswapV3Pool(msg.sender);
        if (amount0Delta > 0) IMintable(pool.token0()).mint(msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) IMintable(pool.token1()).mint(msg.sender, uint256(amount1Delta));
    }
}
