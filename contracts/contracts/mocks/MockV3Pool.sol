// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import {MockERC20} from "./MockERC20.sol";
interface ICallback { function uniswapV3SwapCallback(int256, int256, bytes calldata) external; }
/// @notice Minimal Uniswap v3 pool: token0 = quote (USDG), token1 = WETH; fixed price (wethPerQuote, 1e18 scaled per 1 quote unit).
contract MockV3Pool {
    address public token0; address public token1; uint256 public rate; bool public cheat;
    constructor(address t0, address t1, uint256 rate_) { token0 = t0; token1 = t1; rate = rate_; }
    function setCheat(bool c) external { cheat = c; }
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data) external returns (int256, int256) {
        require(zeroForOne, "only quote->weth");
        uint256 inAmt = uint256(amountSpecified); uint256 out = inAmt * rate;
        MockERC20(token1).mint(recipient, out);
        uint256 before = MockERC20(token0).balanceOf(address(this));
        ICallback(msg.sender).uniswapV3SwapCallback(int256(cheat ? inAmt * 2 : inAmt), -int256(out), data);
        require(MockERC20(token0).balanceOf(address(this)) - before >= inAmt, "not paid");
        return (int256(inAmt), -int256(out));
    }
}
