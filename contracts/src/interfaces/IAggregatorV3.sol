// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IAggregatorV3
/// @notice Minimal Chainlink AggregatorV3 interface used by VeilstopEscrow.
interface IAggregatorV3 {
    /// @notice Number of decimals in the answer.
    function decimals() external view returns (uint8);

    /// @notice Human readable feed description, for example "RHTSLA / USD".
    function description() external view returns (string memory);

    /// @notice Latest round data of the feed.
    /// @return roundId The round ID.
    /// @return answer The price in feed units.
    /// @return startedAt Timestamp when the round started.
    /// @return updatedAt Timestamp of the last update.
    /// @return answeredInRound Deprecated round field.
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);

    /// @notice Data of a past round. Unknown rounds return zeros or revert, depending on the aggregator.
    /// @param roundId The round ID. Chainlink proxies pack the phase into the top 16 bits.
    /// @return roundId_ The round ID.
    /// @return answer The price in feed units.
    /// @return startedAt Timestamp when the round started.
    /// @return updatedAt Timestamp of the round's update.
    /// @return answeredInRound Deprecated round field.
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 roundId_, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
