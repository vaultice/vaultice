// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EngineAdmin, SafeTx} from "./EngineBase.sol";

/// @title VaulticeRewards: the holder-rewards bucket, paid out in hourly rounds.
/// @notice
///  - Funds arrive from VaulticeFees (30% of every fee) in USDG or ETH.
///  - Each round the keeper publishes a Merkle root of (account, amount) computed off chain from token balances
///    weighted by the seconds each wallet held them during the round (pools, contracts and DEAD excluded). A round
///    can only allocate what is unallocated in this contract, so a keeper can never promise more than it holds.
///  - Anyone can push a payout with its proof (the Vaultice server does it for everyone, so holders claim nothing).
///    The money only ever goes to the account in the leaf.
///  - Leftovers of a round older than 30 days can be rolled back into the pool by anyone.
///  - The keeper is timelocked (2 days); the admin can switch it off at once.
contract VaulticeRewards is EngineAdmin {
    using SafeTx for address;

    uint64 public constant EXPIRY = 30 days;
    address public constant KEEPER_DISABLED = address(1);

    struct Round {
        address token;     // address(0) = ETH
        bytes32 root;
        uint128 total;
        uint128 paid;
        uint64 start;      // snapshot window, for /proof
        uint64 end;
        uint64 postedAt;
        uint32 holders;
    }

    address public keeper;
    struct PendingKeeper { address value; uint64 eta; }
    PendingKeeper public pendingKeeper;

    Round[] internal _rounds;
    mapping(address => uint256) public allocated; // token => promised but not yet paid
    mapping(address => uint256) public totalPaid; // token => paid out ever
    mapping(uint256 => mapping(address => bool)) public claimed;

    error NotKeeper();
    error OverBudget();
    error BadProof();
    error AlreadyClaimed();
    error RoundOpen();

    event RoundPosted(uint256 indexed round, address indexed token, bytes32 root, uint256 total, uint32 holders, uint64 start, uint64 end);
    event RewardPaid(uint256 indexed round, address indexed account, address indexed token, uint256 amount);
    event RoundClosed(uint256 indexed round, uint256 returned);
    event PayoutSkipped(uint256 indexed round, address indexed account);
    event KeeperQueued(address keeper, uint64 eta);
    event KeeperChanged(address keeper);
    event Funded(address indexed from, uint256 amount);

    constructor(address admin_, address keeper_) EngineAdmin(admin_) {
        keeper = keeper_;
        emit KeeperChanged(keeper_);
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice What this contract holds in `token` that no round has promised yet.
    function available(address token) public view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        uint256 a = allocated[token];
        return bal > a ? bal - a : 0;
    }

    function postRound(address token, bytes32 root, uint128 total, uint32 holders, uint64 start, uint64 end) external returns (uint256 id) {
        if (msg.sender != keeper || keeper == KEEPER_DISABLED) revert NotKeeper();
        if (root == 0 || total == 0 || end <= start || end > block.timestamp) revert BadParam();
        if (total > available(token)) revert OverBudget();
        allocated[token] += total;
        id = _rounds.length;
        _rounds.push(Round(token, root, total, 0, start, end, uint64(block.timestamp), holders));
        emit RoundPosted(id, token, root, total, holders, start, end);
    }

    /// @notice Pay `account` its share of round `id`. Anyone may call; the money only goes to `account`.
    function payout(uint256 id, address account, uint256 amount, bytes32[] calldata proof) public nonReentrant {
        Round storage r = _rounds[id];
        if (claimed[id][account]) revert AlreadyClaimed();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, amount))));
        if (!_verify(proof, r.root, leaf)) revert BadProof();
        if (r.paid + amount > r.total) revert OverBudget();
        claimed[id][account] = true;
        r.paid += uint128(amount);
        allocated[r.token] -= amount;
        totalPaid[r.token] += amount;
        r.token.send(account, amount);
        emit RewardPaid(id, account, r.token, amount);
    }

    function payoutMany(uint256 id, address[] calldata accounts, uint256[] calldata amounts, bytes32[][] calldata proofs) external {
        if (accounts.length != amounts.length || accounts.length != proofs.length) revert BadParam();
        // one holder that refuses a transfer must not block the others: it is skipped and can be paid later
        for (uint256 i; i < accounts.length; ++i) {
            if (claimed[id][accounts[i]]) continue;
            try this.payout(id, accounts[i], amounts[i], proofs[i]) {} catch { emit PayoutSkipped(id, accounts[i]); }
        }
    }

    /// @notice After EXPIRY, return a round's unpaid remainder to the pool. Anyone may call.
    function closeRound(uint256 id) external {
        Round storage r = _rounds[id];
        if (block.timestamp < r.postedAt + EXPIRY) revert RoundOpen();
        uint256 left = r.total - r.paid;
        if (left == 0) revert NothingPending();
        r.paid = r.total;
        allocated[r.token] -= left;
        emit RoundClosed(id, left);
    }

    function roundCount() external view returns (uint256) { return _rounds.length; }
    function rounds(uint256 id) external view returns (Round memory) { return _rounds[id]; }

    // keeper admin (same pattern as VaulticeBurner)
    function disableKeeper() external onlyAdmin { keeper = KEEPER_DISABLED; emit KeeperChanged(KEEPER_DISABLED); }
    function queueKeeper(address k) external onlyAdmin { pendingKeeper = PendingKeeper(k, _eta()); emit KeeperQueued(k, pendingKeeper.eta); }
    function executeKeeper() external {
        PendingKeeper memory p = pendingKeeper;
        _ready(p.eta);
        delete pendingKeeper;
        keeper = p.value;
        emit KeeperChanged(p.value);
    }
    function _dropPending() internal override { delete pendingKeeper; }

    function _verify(bytes32[] calldata proof, bytes32 root, bytes32 leaf) internal pure returns (bool) {
        bytes32 h = leaf;
        for (uint256 i; i < proof.length; ++i) {
            bytes32 p = proof[i];
            h = h < p ? keccak256(abi.encodePacked(h, p)) : keccak256(abi.encodePacked(p, h));
        }
        return h == root;
    }
}
