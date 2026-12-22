// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test and demo only, never a real launch: a vault stand-in that lets tests set totalRaised / soldOut for the
///      refund rules. Only its deployer can set them.
contract MockRaiseVault {
    uint256 public totalRaised;
    bool public isSoldOut;
    address private immutable owner = msg.sender;

    function set(uint256 raised, bool soldOut) external {
        require(msg.sender == owner, "MockRaiseVault: not owner");
        totalRaised = raised;
        isSoldOut = soldOut;
    }
}
