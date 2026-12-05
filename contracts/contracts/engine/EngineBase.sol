// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice The subset of ERC-20 the engine uses.
interface IERC20Min {
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @notice Minimal SafeERC20-style helpers. `token == address(0)` means native ETH.
library SafeTx {
    error TransferFailed();
    error ApproveFailed();

    function _call(address token, bytes memory data) private returns (bool) {
        if (token.code.length == 0) return false;
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok) return false;
        if (ret.length == 0) return true; // non-standard tokens that return nothing
        if (ret.length < 32) return false;
        return abi.decode(ret, (bool));
    }

    /// @dev Sends ETH or tokens; returns false instead of reverting.
    function trySend(address token, address to, uint256 amount) internal returns (bool ok) {
        if (token == address(0)) {
            (ok, ) = payable(to).call{value: amount}("");
        } else {
            ok = _call(token, abi.encodeCall(IERC20Min.transfer, (to, amount)));
        }
    }

    function send(address token, address to, uint256 amount) internal {
        if (!trySend(token, to, amount)) revert TransferFailed();
    }

    function pull(address token, address from, address to, uint256 amount) internal {
        if (!_call(token, abi.encodeCall(IERC20Min.transferFrom, (from, to, amount)))) revert TransferFailed();
    }

    function approve(address token, address spender, uint256 amount) internal {
        if (!_call(token, abi.encodeCall(IERC20Min.approve, (spender, amount)))) revert ApproveFailed();
    }

    function balanceOf(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : IERC20Min(token).balanceOf(who);
    }
}

/// @title EngineAdmin: one admin, every admin change behind a 2-day timelock, plus a reentrancy lock.
/// @notice Admin handover is two-step AND timelocked: the admin queues a successor, and only after TIMELOCK has passed
///         can that successor accept. The admin can cancel the handover before it is accepted, or renounce for good.
abstract contract EngineAdmin {
    uint64 public constant TIMELOCK = 2 days;

    address public admin;
    address public pendingAdmin;
    uint64 public pendingAdminEta;

    uint256 private _lock = 1;

    error NotAdmin();
    error NotPendingAdmin();
    error TooEarly();
    error NothingPending();
    error BadParam();
    error Reentrant();

    event AdminQueued(address indexed newAdmin, uint64 eta);
    event AdminQueueCancelled(address indexed newAdmin);
    event AdminChanged(address indexed previousAdmin, address indexed newAdmin);

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address admin_) {
        if (admin_ == address(0)) revert BadParam();
        admin = admin_;
        emit AdminChanged(address(0), admin_);
    }

    function queueAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert BadParam();
        pendingAdmin = newAdmin;
        pendingAdminEta = _eta();
        emit AdminQueued(newAdmin, pendingAdminEta);
    }

    function cancelAdmin() external onlyAdmin {
        address p = pendingAdmin;
        if (p == address(0)) revert NothingPending();
        pendingAdmin = address(0);
        pendingAdminEta = 0;
        emit AdminQueueCancelled(p);
    }

    /// @notice The queued successor takes over, no earlier than TIMELOCK after it was queued.
    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        _ready(pendingAdminEta);
        emit AdminChanged(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
        pendingAdminEta = 0;
    }

    /// @notice Give up admin for good. Every queued change is dropped, so the configuration is frozen as it is.
    function renounceAdmin() external virtual onlyAdmin {
        _dropPending();
        pendingAdmin = address(0);
        pendingAdminEta = 0;
        emit AdminChanged(admin, address(0));
        admin = address(0);
    }

    /// @dev Clear every queued (timelocked) change. Called on renounce.
    function _dropPending() internal virtual;

    function _eta() internal view returns (uint64) {
        return uint64(block.timestamp) + TIMELOCK;
    }

    function _ready(uint64 eta) internal view {
        if (eta == 0) revert NothingPending();
        if (block.timestamp < eta) revert TooEarly();
    }
}
