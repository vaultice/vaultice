// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EngineAdmin, SafeTx} from "./EngineBase.sol";

/// @title VaulticeFees: every Vaultice fee lands here and is split into three fixed buckets.
/// @notice Buckets: buyback (-> VaulticeBurner), holder rewards (-> VaulticeRewards), ops (-> opsWallet).
///         - Revenue in ETH (`payETH`, plain transfers) and in one quote token fixed at deploy (USDG, `pay`).
///         - Each payment is tagged with a source (0 CreatorFee, 1 Subscription, 2 X402, 3 Other) and split at once.
///         - `release()` is open to anyone and can only push each bucket to its own destination. There is no other
///           way out: no withdraw, no sweep, no admin transfer.
///         - The admin can only queue changes (split, destinations, admin). They run after a 2-day timelock, inside
///           hard bounds: buyback >= 30%, ops <= 30% (launch: 50 / 30 / 20), total = 100%.
contract VaulticeFees is EngineAdmin {
    using SafeTx for address;

    uint8 public constant SRC_CREATOR_FEE = 0;
    uint8 public constant SRC_SUBSCRIPTION = 1;
    uint8 public constant SRC_X402 = 2;
    uint8 public constant SRC_OTHER = 3;
    uint8 public constant NUM_SOURCES = 4;

    uint8 public constant BUCKET_BUYBACK = 0;
    uint8 public constant BUCKET_REWARDS = 1;
    uint8 public constant BUCKET_OPS = 2;

    uint16 public constant BPS = 10_000;
    uint16 public constant MIN_BUYBACK_BPS = 3_000;
    uint16 public constant MAX_OPS_BPS = 3_000;

    /// @notice The ERC-20 quote token (USDG). ETH is tracked as address(0).
    address public immutable quoteToken;

    uint16 public buybackBps = 5_000;
    uint16 public rewardsBps = 3_000;
    uint16 public opsBps = 2_000;

    address public burner;
    address public rewards;
    address public opsWallet;

    struct PendingSplit {
        uint16 buybackBps;
        uint16 rewardsBps;
        uint16 opsBps;
        uint64 eta; // 0 = nothing queued
    }

    struct PendingDestinations {
        address burner;
        address rewards;
        address opsWallet;
        uint64 eta; // 0 = nothing queued
    }

    PendingSplit public pendingSplit;
    PendingDestinations public pendingDestinations;

    // token => bucket => amount
    mapping(address => uint256[3]) internal _unreleased; // waiting for release()
    mapping(address => uint256[3]) internal _accrued;    // ever credited
    mapping(address => uint256[3]) internal _released;   // ever pushed out
    // token => source => amount
    mapping(address => uint256[4]) internal _bySource;

    error BadSource();
    error ZeroAmount();
    error OutOfBounds();

    event Tithe(
        uint8 indexed source,
        address indexed payer,
        address indexed token,
        uint256 amount,
        bytes32 ref,
        uint256 toBuyback,
        uint256 toRewards,
        uint256 toOps
    );
    event Released(address indexed token, uint8 indexed bucket, address indexed to, uint256 amount);
    event ReleaseFailed(address indexed token, uint8 indexed bucket, address indexed to, uint256 amount);
    event SplitQueued(uint16 buybackBps, uint16 rewardsBps, uint16 opsBps, uint64 eta);
    event SplitQueueCancelled();
    event SplitChanged(uint16 buybackBps, uint16 rewardsBps, uint16 opsBps);
    event DestinationsQueued(address burner, address rewards, address opsWallet, uint64 eta);
    event DestinationsQueueCancelled();
    event DestinationsChanged(address burner, address rewards, address opsWallet);

    constructor(address admin_, address quoteToken_, address burner_, address rewards_, address opsWallet_)
        EngineAdmin(admin_)
    {
        if (quoteToken_.code.length == 0) revert BadParam();
        _checkDestinations(burner_, rewards_, opsWallet_);
        quoteToken = quoteToken_;
        burner = burner_;
        rewards = rewards_;
        opsWallet = opsWallet_;
        emit SplitChanged(buybackBps, rewardsBps, opsBps);
        emit DestinationsChanged(burner_, rewards_, opsWallet_);
    }

    // ------------------------------------------------------------------ revenue in

    /// @notice Pay `amount` of the quote token (pulled with transferFrom; approve first).
    /// @dev Credits what actually arrived (balance difference), so a fee-on-transfer token cannot inflate buckets.
    function pay(uint8 source, uint256 amount, bytes32 ref) external nonReentrant {
        if (source >= NUM_SOURCES) revert BadSource();
        if (amount == 0) revert ZeroAmount();
        address q = quoteToken;
        uint256 before = q.balanceOf(address(this));
        q.pull(msg.sender, address(this), amount);
        uint256 received = q.balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();
        _tithe(source, msg.sender, q, received, ref);
    }

    /// @notice Pay ETH with an explicit source and reference.
    function payETH(uint8 source, bytes32 ref) external payable {
        if (source >= NUM_SOURCES) revert BadSource();
        if (msg.value == 0) revert ZeroAmount();
        _tithe(source, msg.sender, address(0), msg.value, ref);
    }

    /// @notice Plain ETH transfers (e.g. Pons creator-fee claims sent here) count as CreatorFee.
    receive() external payable {
        if (msg.value > 0) _tithe(SRC_CREATOR_FEE, msg.sender, address(0), msg.value, bytes32(0));
    }

    /// @notice Credit ETH or quote token that arrived without going through pay (a direct ERC-20 transfer, a forced
    ///         ETH send) as source Other, so nothing ever sits outside the buckets. Anyone may call.
    function sync() external nonReentrant {
        _syncToken(address(0));
        _syncToken(quoteToken);
    }

    function _syncToken(address token) internal {
        uint256[3] storage u = _unreleased[token];
        uint256 tracked = u[0] + u[1] + u[2];
        uint256 bal = token.balanceOf(address(this));
        if (bal > tracked) _tithe(SRC_OTHER, msg.sender, token, bal - tracked, bytes32("SYNC"));
    }

    function _tithe(uint8 source, address payer, address token, uint256 amount, bytes32 ref) internal {
        // rewards and ops round down; the rounding dust goes to buyback
        uint256 toRewards = (amount * rewardsBps) / BPS;
        uint256 toOps = (amount * opsBps) / BPS;
        uint256 toBuyback = amount - toRewards - toOps;

        uint256[3] storage u = _unreleased[token];
        uint256[3] storage a = _accrued[token];
        u[BUCKET_BUYBACK] += toBuyback;
        u[BUCKET_REWARDS] += toRewards;
        u[BUCKET_OPS] += toOps;
        a[BUCKET_BUYBACK] += toBuyback;
        a[BUCKET_REWARDS] += toRewards;
        a[BUCKET_OPS] += toOps;
        _bySource[token][source] += amount;

        emit Tithe(source, payer, token, amount, ref, toBuyback, toRewards, toOps);
    }

    // ------------------------------------------------------------------ revenue out

    /// @notice Push every bucket (ETH and quote token) to its destination. Anyone may call.
    /// @dev A destination that refuses a transfer does not block the others: that bucket stays and ReleaseFailed is
    ///      emitted. Funds can only ever go to burner / rewards / opsWallet respectively.
    function release() external nonReentrant {
        _releaseToken(address(0));
        _releaseToken(quoteToken);
    }

    function _releaseToken(address token) internal {
        address[3] memory dest = [burner, rewards, opsWallet];
        uint256[3] storage u = _unreleased[token];
        for (uint8 b = 0; b < 3; b++) {
            uint256 amt = u[b];
            if (amt == 0) continue;
            u[b] = 0;
            if (token.trySend(dest[b], amt)) {
                _released[token][b] += amt;
                emit Released(token, b, dest[b], amt);
            } else {
                u[b] = amt;
                emit ReleaseFailed(token, b, dest[b], amt);
            }
        }
    }

    // ------------------------------------------------------------------ timelocked admin

    function queueSplit(uint16 buyback, uint16 rewardsShare, uint16 ops) external onlyAdmin {
        _checkSplit(buyback, rewardsShare, ops);
        uint64 eta = _eta();
        pendingSplit = PendingSplit(buyback, rewardsShare, ops, eta);
        emit SplitQueued(buyback, rewardsShare, ops, eta);
    }

    function cancelSplit() external onlyAdmin {
        if (pendingSplit.eta == 0) revert NothingPending();
        delete pendingSplit;
        emit SplitQueueCancelled();
    }

    /// @notice Apply the queued split once its timelock has passed. Anyone may call.
    function executeSplit() external {
        PendingSplit memory p = pendingSplit;
        _ready(p.eta);
        _checkSplit(p.buybackBps, p.rewardsBps, p.opsBps);
        delete pendingSplit;
        buybackBps = p.buybackBps;
        rewardsBps = p.rewardsBps;
        opsBps = p.opsBps;
        emit SplitChanged(p.buybackBps, p.rewardsBps, p.opsBps);
    }

    function queueDestinations(address burner_, address rewards_, address opsWallet_) external onlyAdmin {
        _checkDestinations(burner_, rewards_, opsWallet_);
        uint64 eta = _eta();
        pendingDestinations = PendingDestinations(burner_, rewards_, opsWallet_, eta);
        emit DestinationsQueued(burner_, rewards_, opsWallet_, eta);
    }

    function cancelDestinations() external onlyAdmin {
        if (pendingDestinations.eta == 0) revert NothingPending();
        delete pendingDestinations;
        emit DestinationsQueueCancelled();
    }

    /// @notice Apply the queued destinations once their timelock has passed. Anyone may call.
    function executeDestinations() external {
        PendingDestinations memory p = pendingDestinations;
        _ready(p.eta);
        delete pendingDestinations;
        burner = p.burner;
        rewards = p.rewards;
        opsWallet = p.opsWallet;
        emit DestinationsChanged(p.burner, p.rewards, p.opsWallet);
    }

    function _dropPending() internal override {
        if (pendingSplit.eta != 0) { delete pendingSplit; emit SplitQueueCancelled(); }
        if (pendingDestinations.eta != 0) { delete pendingDestinations; emit DestinationsQueueCancelled(); }
    }

    function _checkSplit(uint16 buyback, uint16 rewardsShare, uint16 ops) internal pure {
        if (uint256(buyback) + rewardsShare + ops != BPS) revert OutOfBounds();
        if (buyback < MIN_BUYBACK_BPS || ops > MAX_OPS_BPS) revert OutOfBounds();
    }

    function _checkDestinations(address b, address p, address o) internal pure {
        if (b == address(0) || p == address(0) || o == address(0)) revert BadParam();
    }

    // ------------------------------------------------------------------ views for /proof

    /// @notice Waiting in a bucket for the next release().
    function unreleased(address token, uint8 bucket) external view returns (uint256) { return _unreleased[token][bucket]; }

    /// @notice Ever credited to a bucket.
    function accrued(address token, uint8 bucket) external view returns (uint256) { return _accrued[token][bucket]; }

    /// @notice Ever pushed from a bucket to its destination.
    function released(address token, uint8 bucket) external view returns (uint256) { return _released[token][bucket]; }

    /// @notice Ever received from a source.
    function totalBySource(address token, uint8 source) external view returns (uint256) { return _bySource[token][source]; }

    /// @notice Everything for one token in one call: [buyback, rewards, ops] x (unreleased, accrued, released) and per source.
    function stats(address token)
        external
        view
        returns (uint256[3] memory unreleased_, uint256[3] memory accrued_, uint256[3] memory released_, uint256[4] memory bySource)
    {
        return (_unreleased[token], _accrued[token], _released[token], _bySource[token]);
    }
}
