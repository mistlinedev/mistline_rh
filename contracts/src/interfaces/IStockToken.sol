// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IStockToken
/// @notice The part of the Robinhood Stock Token (ERC-8056) interface that VeilstopEscrow reads.
interface IStockToken {
    /// @notice True while the issuer has frozen the oracle, for example around a corporate action.
    function oraclePaused() external view returns (bool);
}
