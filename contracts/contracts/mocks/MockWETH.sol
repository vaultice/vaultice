// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
import {MockERC20} from "./MockERC20.sol";
contract MockWETH is MockERC20 {
    constructor() MockERC20("Wrapped Ether", "WETH", 18) {}
    function withdraw(uint256 amount) external { _move(msg.sender, address(0xdead), amount); (bool ok,) = msg.sender.call{value: amount}(""); require(ok, "eth"); }
    receive() external payable {}
}
