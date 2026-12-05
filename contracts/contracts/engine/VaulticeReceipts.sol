// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EngineAdmin} from "./EngineBase.sol";

/// @title VaulticeReceipts: one Merkle root per hour over that hour's agent payments.
/// @notice The keeper reads every `Paid` event of every Vaultice wallet in an hour, builds a Merkle tree of
///         keccak256(abi.encode(wallet, nonce, token, to, amount, fee, ref, txHash)) leaves and commits the root.
///         A committed hour can never be changed. Anyone can rebuild the tree from the events and check the root,
///         and any single payment can be proven against it with `verify`.
contract VaulticeReceipts is EngineAdmin {
    struct Receipt {
        bytes32 root;
        uint32 count;
        uint64 committedAt;
        uint128 volume; // sum of amounts in the fee tokens, for /proof (USDG units)
    }

    address public keeper;
    struct PendingKeeper { address value; uint64 eta; }
    PendingKeeper public pendingKeeper;

    mapping(uint64 => Receipt) public receipts; // hour index (timestamp / 3600) => receipt
    uint64[] internal _hours;

    error NotKeeper();
    error AlreadyCommitted();
    error HourNotOver();

    event ReceiptCommitted(uint64 indexed hour, bytes32 root, uint32 count, uint128 volume);
    event KeeperQueued(address keeper, uint64 eta);
    event KeeperChanged(address keeper);

    constructor(address admin_, address keeper_) EngineAdmin(admin_) {
        keeper = keeper_;
        emit KeeperChanged(keeper_);
    }

    function commit(uint64 hour, bytes32 root, uint32 count, uint128 volume) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (receipts[hour].committedAt != 0) revert AlreadyCommitted();
        if ((uint256(hour) + 1) * 3600 > block.timestamp) revert HourNotOver();
        if (root == 0 && count != 0) revert BadParam();
        receipts[hour] = Receipt(root, count, uint64(block.timestamp), volume);
        _hours.push(hour);
        emit ReceiptCommitted(hour, root, count, volume);
    }

    function verify(uint64 hour, bytes32 leaf, bytes32[] calldata proof) external view returns (bool) {
        bytes32 h = leaf;
        for (uint256 i; i < proof.length; ++i) {
            bytes32 p = proof[i];
            h = h < p ? keccak256(abi.encodePacked(h, p)) : keccak256(abi.encodePacked(p, h));
        }
        return h == receipts[hour].root && h != 0;
    }

    function hourCount() external view returns (uint256) { return _hours.length; }
    function hourAt(uint256 i) external view returns (uint64) { return _hours[i]; }

    function queueKeeper(address k) external onlyAdmin { pendingKeeper = PendingKeeper(k, _eta()); emit KeeperQueued(k, pendingKeeper.eta); }
    function executeKeeper() external {
        PendingKeeper memory p = pendingKeeper;
        _ready(p.eta);
        delete pendingKeeper;
        keeper = p.value;
        emit KeeperChanged(p.value);
    }
    function _dropPending() internal override { delete pendingKeeper; }
}
