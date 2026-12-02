// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title TestnetUSDG
/// @notice Stand-in for USDG on Robinhood Chain testnet, which has no official USDG.
/// @dev Testnet only. Six decimals like the real USDG. Only the owner can mint.
contract TestnetUSDG is ERC20, Ownable {
    /// @notice Deploys the token.
    /// @param initialOwner Account allowed to mint.
    constructor(address initialOwner) ERC20("Veilstop Testnet USDG", "tUSDG") Ownable(initialOwner) {}

    /// @notice Mints `amount` to `to`.
    /// @param to Receiver.
    /// @param amount Amount in token units (6 decimals).
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    /// @notice Token decimals, same as USDG.
    /// @return Always 6.
    function decimals() public pure override returns (uint8) {
        return 6;
    }
}
