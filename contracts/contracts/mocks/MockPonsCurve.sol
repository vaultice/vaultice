// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {MockERC20} from "./MockERC20.sol";

/// @notice Pons-style bonding curve stand-in: mints `rate` tokens per wei of ETH to the recipient.
/// mode 0 = honest; 1 = mints to `thief` instead of recipient; 2 = delivers half and ignores minTokensOut.
contract MockPonsCurve {
    MockERC20 public immutable token;
    uint256 public immutable rate;
    uint8 public mode;
    address public thief;

    constructor(MockERC20 token_, uint256 rate_) { token = token_; rate = rate_; }

    function setMode(uint8 m, address t) external { mode = m; thief = t; }

    function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) external payable returns (uint256 out) {
        require(msg.value == quoteIn, "quoteIn != msg.value");
        out = quoteIn * rate;
        if (mode == 2) out /= 2;
        else require(out >= minTokensOut, "slippage");
        token.mint(mode == 1 ? thief : recipient, out);
    }
}
