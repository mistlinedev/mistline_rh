// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Chainlink style feed whose answer and timestamp the test sets.
contract MockAggregator {
    uint8 public immutable decimals;
    string public description;
    int256 internal _answer;
    uint256 internal _updatedAt;
    uint80 internal _roundId;
    /// @notice Offset added to every round ID, to mimic a Chainlink proxy's phase bits.
    uint80 public roundBase;
    /// @notice When set, getRoundData of an unknown round reverts like older aggregators.
    bool public revertOnUnknown;

    mapping(uint80 => int256) internal _answers;
    mapping(uint80 => uint256) internal _times;

    /// @param decimals_ Feed decimals.
    /// @param description_ Feed description.
    constructor(uint8 decimals_, string memory description_) {
        decimals = decimals_;
        description = description_;
    }

    /// @notice Sets the latest answer and its update time as a new round.
    function set(int256 answer, uint256 updatedAt) external {
        _answer = answer;
        _updatedAt = updatedAt;
        _roundId++;
        _answers[roundBase + _roundId] = answer;
        _times[roundBase + _roundId] = updatedAt;
    }

    /// @notice Sets the round ID offset. Call before the first set.
    function setRoundBase(uint80 base) external {
        roundBase = base;
    }

    /// @notice Makes unknown rounds revert instead of returning zeros.
    function setRevertOnUnknown(bool on) external {
        revertOnUnknown = on;
    }

    /// @notice Latest round in the AggregatorV3 shape.
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        uint80 id = roundBase + _roundId;
        return (id, _answer, _updatedAt, _updatedAt, id);
    }

    /// @notice A past round in the AggregatorV3 shape.
    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        if (revertOnUnknown && _times[roundId] == 0) revert("No data present");
        return (roundId, _answers[roundId], _times[roundId], _times[roundId], roundId);
    }
}

/// @notice Freely mintable ERC-20 with configurable decimals, used as USDG.
contract MockERC20 is ERC20 {
    uint8 internal immutable _decimals;

    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    /// @param decimals_ Token decimals.
    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    /// @notice Mints tokens to `to`.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @inheritdoc ERC20
    function decimals() public view override returns (uint8) {
        return _decimals;
    }
}

/// @notice Stock Token mock with the ERC-8056 oraclePaused flag. It can also revert on oraclePaused,
/// like the testnet faucet tokens do.
contract MockStockToken is ERC20 {
    bool public pauseSupported = true;
    bool internal _oraclePaused;

    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    /// @notice Mints tokens to `to`.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Sets the oracle pause flag.
    function setOraclePaused(bool paused) external {
        _oraclePaused = paused;
    }

    /// @notice Makes oraclePaused revert when false.
    function setPauseSupported(bool supported) external {
        pauseSupported = supported;
    }

    /// @notice ERC-8056 oracle pause flag.
    function oraclePaused() external view returns (bool) {
        require(pauseSupported, "oraclePaused unsupported");
        return _oraclePaused;
    }
}

/// @notice Stock Token that calls back into a target on its next transfer, to test reentrancy guards.
contract ReentrantStockToken is MockStockToken {
    address public target;
    bytes public payload;
    bool public armed;

    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    constructor(string memory name_, string memory symbol_) MockStockToken(name_, symbol_) {}

    /// @notice Arms the hook for the next transfer.
    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        armed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed) {
            armed = false;
            (bool ok, bytes memory ret) = target.call(payload);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}

/// @notice Token that delivers less than the transferred amount.
contract FeeOnTransferToken is MockStockToken {
    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    constructor(string memory name_, string memory symbol_) MockStockToken(name_, symbol_) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}
