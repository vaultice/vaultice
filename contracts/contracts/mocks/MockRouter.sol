// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {MockERC20} from "./MockERC20.sol";

/// @notice DEX-router stand-in, driven by calldata the keeper builds.
contract MockRouter {
    MockERC20 public immutable crusade;

    constructor(MockERC20 crusade_) { crusade = crusade_; }

    /// @notice Pull `amountIn` of `tokenIn` (or take msg.value for ETH) and mint `out` CRUSADE to `to`.
    function swap(address tokenIn, uint256 amountIn, uint256 out, address to) external payable {
        if (tokenIn == address(0)) require(msg.value == amountIn, "eth");
        else MockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        crusade.mint(to, out);
    }

    /// @notice A swap that also abuses a flawed token to take `extra` more than approved.
    function swapAndSkim(address tokenIn, uint256 amountIn, uint256 extra, uint256 out, address to) external {
        MockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        MockERC20(tokenIn).forceTransfer(msg.sender, address(this), extra);
        crusade.mint(to, out);
    }
}
