// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IUniswapV3PoolMinimal
/// @notice The Uniswap v3 pool functions VeilstopEscrow calls.
interface IUniswapV3PoolMinimal {
    /// @notice First token of the pool, sorted by address.
    function token0() external view returns (address);

    /// @notice Second token of the pool, sorted by address.
    function token1() external view returns (address);

    /// @notice Current pool state. Only sqrtPriceX96 is used.
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    /// @notice Swaps through the pool and calls uniswapV3SwapCallback on the caller to collect the input.
    /// @param recipient Receiver of the output tokens.
    /// @param zeroForOne True to sell token0 for token1.
    /// @param amountSpecified Positive for exact input.
    /// @param sqrtPriceLimitX96 Price limit of the swap.
    /// @param data Passed through to the callback.
    /// @return amount0 Token0 balance delta of the pool.
    /// @return amount1 Token1 balance delta of the pool.
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}
