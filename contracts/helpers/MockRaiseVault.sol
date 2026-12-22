// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test-only vault stand-in: lets unit tests set totalRaised / soldOut for the refund rules.
contract MockRaiseVault {
    uint256 public totalRaised;
    bool public isSoldOut;

    function set(uint256 raised, bool soldOut) external {
        totalRaised = raised;
        isSoldOut = soldOut;
    }
}
