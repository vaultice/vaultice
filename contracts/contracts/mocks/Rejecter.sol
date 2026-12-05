// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
/// @notice Refuses ETH: used to check that one bad holder does not block a reward round.
contract Rejecter { receive() external payable { revert("no"); } }
