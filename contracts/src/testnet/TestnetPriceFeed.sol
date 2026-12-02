// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title TestnetPriceFeed
/// @notice Chainlink AggregatorV3 stand-in for Robinhood Chain testnet, which has no Chainlink feeds.
/// @dev Testnet only. An updater pushes prices, usually mirrored from the mainnet feed by a script.
/// Every push gets a new round ID and the current block timestamp, like a real report. Past rounds stay
/// readable through getRoundData, which trailing stops need.
contract TestnetPriceFeed is Ownable {
    /// @notice Feed decimals (8, like the Robinhood Chain equity feeds).
    uint8 public constant decimals = 8;
    /// @notice Feed version reported to AggregatorV3 readers. Version 2 keeps round history.
    uint256 public constant version = 2;
    /// @notice Human readable pair, for example "TSLA / USD (testnet mirror)".
    string public description;
    /// @notice Account allowed to push prices next to the owner.
    address public updater;

    int256 internal _answer;
    uint256 internal _updatedAt;
    uint80 internal _roundId;

    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    mapping(uint80 roundId => Round) internal _rounds;

    /// @notice Emitted on every price push.
    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);
    /// @notice Emitted when the updater changes.
    event UpdaterChanged(address indexed previousUpdater, address indexed newUpdater);

    error NotUpdater();
    error InvalidAnswer();

    /// @notice Deploys the feed.
    /// @param initialOwner Admin of the updater role.
    /// @param updater_ Initial price pusher.
    /// @param description_ Pair description.
    constructor(address initialOwner, address updater_, string memory description_) Ownable(initialOwner) {
        updater = updater_;
        description = description_;
        emit UpdaterChanged(address(0), updater_);
    }

    /// @notice Pushes a new price stamped with the current block time.
    /// @param answer Price in feed units (8 decimals). Must be positive.
    function setAnswer(int256 answer) external {
        if (msg.sender != updater && msg.sender != owner()) revert NotUpdater();
        if (answer <= 0) revert InvalidAnswer();
        _answer = answer;
        _updatedAt = block.timestamp;
        _roundId++;
        _rounds[_roundId] = Round({answer: answer, updatedAt: block.timestamp});
        emit AnswerUpdated(answer, _roundId, block.timestamp);
    }

    /// @notice Changes the price pusher.
    /// @param newUpdater New updater, zero to leave only the owner.
    function setUpdater(address newUpdater) external onlyOwner {
        emit UpdaterChanged(updater, newUpdater);
        updater = newUpdater;
    }

    /// @notice Latest round in the AggregatorV3 shape.
    /// @return roundId Current round.
    /// @return answer Latest price, zero before the first push.
    /// @return startedAt Same as updatedAt.
    /// @return updatedAt Block time of the latest push.
    /// @return answeredInRound Same as roundId.
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }

    /// @notice A past round in the AggregatorV3 shape. Unknown rounds return zeros, like OCR aggregators.
    /// @param roundId_ Round to read.
    /// @return roundId The requested round.
    /// @return answer Price of that round, zero when unknown.
    /// @return startedAt Same as updatedAt.
    /// @return updatedAt Block time of that push, zero when unknown.
    /// @return answeredInRound Same as roundId.
    function getRoundData(uint80 roundId_)
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        Round memory r = _rounds[roundId_];
        return (roundId_, r.answer, r.updatedAt, r.updatedAt, roundId_);
    }
}
