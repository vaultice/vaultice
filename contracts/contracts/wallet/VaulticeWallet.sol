// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IMLDSA65Verifier {
    function verify(bytes calldata m, bytes calldata ctx, bytes calldata sig, address dataA, address dataB) external view returns (bool);
}

interface ISLHDSA128sVerifier {
    function verify(bytes calldata m, bytes calldata ctx, bytes calldata sig, bytes32 pk) external view returns (bool);
}

/// @notice What the wallet asks its factory: the fee for one payment, and where fees go.
interface IVaulticeFeeHook {
    function chargeFee(address owner, address token, uint256 amount) external returns (uint256 fee, address feeEngine);
}

/// @title VaulticeWallet: one contract wallet per AI agent, paying over x402 with a post-quantum key.
/// @notice
///  - Agent key, ML-DSA-65 (FIPS 204): signs each payment. Anyone (a relayer) may submit the signed payment; the
///    signature is checked on chain by MLDSA65Verifier. Each payment carries a nonce, so a signature works once.
///  - Rules checked on every payment, whatever the agent signs: STOP, allowlist, per-payment cap, daily limit.
///    A stolen agent key inherits exactly these limits.
///  - Owner (an address the person controls): sets the rules, presses STOP / lifts it, rotates the agent key,
///    withdraws. Guardians can also press STOP, never lift it.
///  - Recovery: the owner's cold SLH-DSA-SHA2-128s key, or `threshold` of the guardians, can replace the owner (and
///    the agent key) after a delay of at least one day, during which the current owner can cancel.
///  - Fees: the factory decides the fee (0.5% at launch, holders get a daily free quota) and the fee engine it goes
///    to. The fee is paid on top of the amount and counts toward the daily limit.
///  No admin, no upgrade path, no way for Vaultice to move funds.
contract VaulticeWallet {
    struct AgentKey {
        address dataA;  // Â = ExpandA(rho), NTT domain (MLDSA65Verifier layout)
        address dataB;  // tr || NTT(t1 * 2^d)
        bytes32 pkHash; // keccak256 of the 1,952-byte public key
    }

    struct Payment {
        address token;    // address(0) = ETH
        address to;
        uint256 amount;
        bytes32 ref;      // x402 payment reference (hash of the 402 challenge)
        uint64 deadline;
    }

    struct Rule {
        uint128 dailyLimit;
        uint128 perPaymentCap;
    }

    struct Spent {
        uint64 day;
        uint192 amount;
    }

    bytes32 public constant PAY_TYPEHASH = keccak256("VAULTICE_V1_PAY");
    bytes32 public constant PAY_BATCH_TYPEHASH = keccak256("VAULTICE_V1_PAY_BATCH");
    uint256 public constant MAX_BATCH = 64;
    bytes32 public constant RECOVERY_TYPEHASH = keccak256("VAULTICE_V1_RECOVERY");
    bytes public constant PAY_CONTEXT = "VAULTICE_V1_PAY";
    bytes public constant RECOVERY_CONTEXT = "VAULTICE_V1_RECOVERY";
    uint256 internal constant A_CODE = 23041; // 1 + 30 * 768
    uint256 internal constant B_CODE = 4673;  // 1 + 64 + 6 * 768
    uint32 public constant MIN_DELAY = 1 days;

    IMLDSA65Verifier public immutable mldsa;
    ISLHDSA128sVerifier public immutable slhdsa;

    address public factory;
    address public owner;
    AgentKey public agentKey;
    bytes32 public recoveryKey;   // SLH-DSA-SHA2-128s public key (PK.seed || PK.root), 0 = none
    uint64 public nonce;          // payments made so far
    uint64 public recoveryNonce;
    uint32 public policyVersion;  // bumped on every agent-key change; part of every signed digest
    bool public stopped;
    bool public allowAny;
    bool private _initialized;

    mapping(address => Rule) public rules;            // token => limits
    mapping(address => Spent) internal _spent;        // token => spent today (amount + fee)
    mapping(address => bool) public allowed;          // payee => allowed

    // recovery (cold key or guardians)
    address[] internal _guardians;
    uint8 public threshold;
    uint32 public recoveryDelay;
    uint32 public recoveryEpoch;
    mapping(bytes32 => uint256) public approvals;
    mapping(bytes32 => uint64) public readyAt;

    uint256 public totalPayments;
    mapping(address => uint256) public totalPaid;     // token => paid to payees
    mapping(address => uint256) public totalFees;     // token => fees paid

    event Initialized(address indexed factory, address indexed owner, bytes32 pkHash, bytes32 recoveryKey);
    event Paid(uint64 indexed nonce, address indexed token, address indexed to, uint256 amount, uint256 fee, bytes32 ref);
    event RuleSet(address indexed token, uint256 dailyLimit, uint256 perPaymentCap);
    event AllowSet(address indexed payee, bool allowed);
    event AllowAnySet(bool allowAny);
    event Stopped(address indexed by);
    event Resumed();
    event AgentKeyRotated(uint32 indexed policyVersion, bytes32 pkHash);
    event OwnerSet(address indexed owner);
    event RecoveryKeySet(bytes32 recoveryKey);
    event GuardiansSet(address[] guardians, uint8 threshold, uint32 delay);
    event RecoveryApproved(bytes32 indexed id, address indexed by, uint64 readyAt);
    event RecoveryExecuted(bytes32 indexed id, address newOwner);
    event RecoveryCancelled(uint32 epoch);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error AlreadyInitialized();
    error NotOwner();
    error NotGuardian();
    error Expired();
    error BadSignature();
    error IsStopped();
    error NotAllowed();
    error OverCap();
    error OverDailyLimit();
    error BadConfig();
    error NotReady();
    error NoRecoveryKey();
    error TransferFailed();

    constructor(IMLDSA65Verifier mldsa_, ISLHDSA128sVerifier slhdsa_) {
        mldsa = mldsa_;
        slhdsa = slhdsa_;
        _initialized = true; // the implementation itself can never be initialised
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function initialize(address owner_, AgentKey calldata key, bytes32 recoveryKey_, uint32 recoveryDelay_) external {
        if (_initialized) revert AlreadyInitialized();
        if (owner_ == address(0) || recoveryDelay_ < MIN_DELAY) revert BadConfig();
        _initialized = true;
        _checkKey(key);
        factory = msg.sender;
        owner = owner_;
        agentKey = key;
        recoveryKey = recoveryKey_;
        recoveryDelay = recoveryDelay_;
        emit Initialized(msg.sender, owner_, key.pkHash, recoveryKey_);
    }

    // ------------------------------------------------------------------ payments (agent key, ML-DSA-65)

    /// @notice The 32-byte digest the agent key signs (ML-DSA-65, context "VAULTICE_V1_PAY") for one payment.
    function payDigest(Payment calldata p) public view returns (bytes32) {
        return keccak256(abi.encode(PAY_TYPEHASH, block.chainid, address(this), policyVersion, nonce, p.token, p.to, p.amount, p.ref, p.deadline));
    }

    /// @notice Make one payment signed by the agent key. Callable by anyone (a relayer). Rules are checked first.
    function pay(Payment calldata p, bytes calldata sig) external returns (uint256 fee) {
        _checkRules(p);
        _verify(payDigest(p), sig);
        fee = _settle(nonce - 1, p);
    }

    /// @notice The digest the agent key signs for a batch: one ML-DSA-65 signature covers every payment in it,
    ///         so the cost of the post-quantum check is shared across the batch.
    function batchDigest(Payment[] calldata ps) public view returns (bytes32) {
        return keccak256(abi.encode(PAY_BATCH_TYPEHASH, block.chainid, address(this), policyVersion, nonce, keccak256(abi.encode(ps))));
    }

    /// @notice Make up to MAX_BATCH payments with one agent signature. Every payment is checked against the rules on
    ///         its own (cap, allowlist, daily limit counted cumulatively). One failure reverts the whole batch.
    function payBatch(Payment[] calldata ps, bytes calldata sig) external returns (uint256 fees) {
        uint256 len = ps.length;
        if (len == 0 || len > MAX_BATCH) revert BadConfig();
        for (uint256 i; i < len; ++i) _checkRules(ps[i]);
        _verify(batchDigest(ps), sig);
        uint64 n = nonce - 1;
        for (uint256 i; i < len; ++i) fees += _settle(n, ps[i]);
    }

    /// @dev Cheap rule checks, before the expensive signature check.
    function _checkRules(Payment calldata p) internal view {
        if (block.timestamp > p.deadline) revert Expired();
        if (stopped) revert IsStopped();
        if (!allowAny && !allowed[p.to]) revert NotAllowed();
        if (p.amount == 0 || p.amount > rules[p.token].perPaymentCap) revert OverCap();
    }

    /// @dev ML-DSA-65 check against the current agent key; consumes the nonce.
    function _verify(bytes32 digest, bytes calldata sig) internal {
        AgentKey memory k = agentKey;
        if (!mldsa.verify(abi.encodePacked(digest), PAY_CONTEXT, sig, k.dataA, k.dataB)) revert BadSignature();
        unchecked { ++nonce; }
    }

    function _settle(uint64 n, Payment calldata p) internal returns (uint256 fee) {
        address engine;
        (fee, engine) = IVaulticeFeeHook(factory).chargeFee(owner, p.token, p.amount);
        _useLimit(p.token, p.amount + fee);
        _send(p.token, p.to, p.amount);
        if (fee != 0) _payFee(p.token, engine, fee, p.ref);
        totalPayments++;
        totalPaid[p.token] += p.amount;
        totalFees[p.token] += fee;
        emit Paid(n, p.token, p.to, p.amount, fee, p.ref);
    }

    function _useLimit(address token, uint256 total) internal {
        uint64 day = uint64(block.timestamp / 1 days);
        Spent storage s = _spent[token];
        uint256 used = (s.day == day ? s.amount : 0) + total;
        if (used > rules[token].dailyLimit) revert OverDailyLimit();
        s.day = day;
        s.amount = uint192(used);
    }

    function spentToday(address token) external view returns (uint256) {
        Spent storage s = _spent[token];
        return s.day == uint64(block.timestamp / 1 days) ? s.amount : 0;
    }

    // ------------------------------------------------------------------ owner

    function setRule(address token, uint128 dailyLimit, uint128 perPaymentCap) external onlyOwner {
        if (perPaymentCap > dailyLimit) revert BadConfig();
        rules[token] = Rule(dailyLimit, perPaymentCap);
        emit RuleSet(token, dailyLimit, perPaymentCap);
    }

    function setAllowed(address payee, bool ok) external onlyOwner {
        allowed[payee] = ok;
        emit AllowSet(payee, ok);
    }

    function setAllowAny(bool any) external onlyOwner {
        allowAny = any;
        emit AllowAnySet(any);
    }

    /// @notice STOP: the owner or any guardian freezes all payments at once.
    function stop() external {
        if (msg.sender != owner && !_isGuardian(msg.sender)) revert NotGuardian();
        stopped = true;
        emit Stopped(msg.sender);
    }

    /// @notice Only the owner lifts STOP.
    function resume() external onlyOwner {
        stopped = false;
        emit Resumed();
    }

    /// @notice New agent key, same wallet address. Every signature made with the old key stops working at once.
    function rotateAgentKey(AgentKey calldata key) external onlyOwner {
        _setAgentKey(key);
    }

    function setOwner(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert BadConfig();
        owner = newOwner;
        emit OwnerSet(newOwner);
    }

    function setRecoveryKey(bytes32 key) external onlyOwner {
        recoveryKey = key;
        _cancel();
        emit RecoveryKeySet(key);
    }

    function setGuardians(address[] calldata guardians_, uint8 threshold_, uint32 delay) external onlyOwner {
        if (guardians_.length > 8 || threshold_ > guardians_.length || delay < MIN_DELAY ||
            (guardians_.length > 0 && threshold_ == 0)) revert BadConfig();
        _guardians = guardians_;
        threshold = threshold_;
        recoveryDelay = delay;
        _cancel();
        emit GuardiansSet(guardians_, threshold_, delay);
    }

    /// @notice Cancel every pending recovery (guardian or cold key).
    function cancelRecovery() external onlyOwner {
        _cancel();
    }

    /// @notice Non-custodial: the owner can always take funds out.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        _send(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    // ------------------------------------------------------------------ recovery

    function recoveryId(address newOwner, AgentKey calldata key) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), recoveryEpoch, newOwner, key.dataA, key.dataB, key.pkHash));
    }

    /// @notice Digest the cold SLH-DSA key signs (context "VAULTICE_V1_RECOVERY") to propose a new owner and agent key.
    function recoveryDigest(address newOwner, AgentKey calldata key, uint64 deadline) public view returns (bytes32) {
        return keccak256(abi.encode(RECOVERY_TYPEHASH, block.chainid, address(this), recoveryEpoch, recoveryNonce, newOwner, key.dataA, key.dataB, key.pkHash, deadline));
    }

    /// @notice Start recovery with the cold key. Ready after recoveryDelay unless the owner cancels.
    function startColdRecovery(address newOwner, AgentKey calldata key, uint64 deadline, bytes calldata sig) external {
        if (recoveryKey == 0) revert NoRecoveryKey();
        if (block.timestamp > deadline) revert Expired();
        if (newOwner == address(0)) revert BadConfig();
        _checkKey(key);
        if (!slhdsa.verify(abi.encodePacked(recoveryDigest(newOwner, key, deadline)), RECOVERY_CONTEXT, sig, recoveryKey)) revert BadSignature();
        unchecked { ++recoveryNonce; }
        bytes32 id = recoveryId(newOwner, key);
        if (readyAt[id] == 0) readyAt[id] = uint64(block.timestamp) + recoveryDelay;
        emit RecoveryApproved(id, address(0), readyAt[id]);
    }

    /// @notice A guardian approves a recovery. Once `threshold` approve, it is ready after recoveryDelay.
    function approveRecovery(address newOwner, AgentKey calldata key) external {
        uint256 g = _guardianIndex(msg.sender);
        if (newOwner == address(0)) revert BadConfig();
        _checkKey(key);
        bytes32 id = recoveryId(newOwner, key);
        uint256 mask = approvals[id] | (1 << g);
        approvals[id] = mask;
        if (readyAt[id] == 0 && _popcount(mask) >= threshold) readyAt[id] = uint64(block.timestamp) + recoveryDelay;
        emit RecoveryApproved(id, msg.sender, readyAt[id]);
    }

    /// @notice Finish a ready recovery. Callable by anyone.
    function executeRecovery(address newOwner, AgentKey calldata key) external {
        bytes32 id = recoveryId(newOwner, key);
        uint64 t = readyAt[id];
        if (t == 0 || block.timestamp < t) revert NotReady();
        unchecked { ++recoveryEpoch; }
        owner = newOwner;
        emit OwnerSet(newOwner);
        _setAgentKey(key);
        emit RecoveryExecuted(id, newOwner);
    }

    function guardians() external view returns (address[] memory) {
        return _guardians;
    }

    // ------------------------------------------------------------------ internals

    function _setAgentKey(AgentKey memory key) internal {
        _checkKey(key);
        agentKey = key;
        unchecked { ++policyVersion; }
        emit AgentKeyRotated(policyVersion, key.pkHash);
    }

    function _cancel() internal {
        unchecked { ++recoveryEpoch; }
        emit RecoveryCancelled(recoveryEpoch);
    }

    function _checkKey(AgentKey memory key) internal view {
        if (key.dataA.code.length != A_CODE || key.dataB.code.length != B_CODE || key.pkHash == 0) revert BadConfig();
    }

    function _isGuardian(address who) internal view returns (bool) {
        for (uint256 i; i < _guardians.length; ++i) if (_guardians[i] == who) return true;
        return false;
    }

    function _guardianIndex(address who) internal view returns (uint256) {
        for (uint256 i; i < _guardians.length; ++i) if (_guardians[i] == who) return i;
        revert NotGuardian();
    }

    function _send(address token, address to, uint256 amount) internal {
        bool ok;
        if (token == address(0)) {
            (ok,) = to.call{value: amount}("");
        } else {
            bytes memory r;
            (ok, r) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            ok = ok && (r.length == 0 ? token.code.length > 0 : abi.decode(r, (bool)));
        }
        if (!ok) revert TransferFailed();
    }

    /// @dev Fees go through the engine's pay/payETH so each one is recorded with source X402 and the payment ref.
    function _payFee(address token, address engine, uint256 fee, bytes32 ref) internal {
        bool ok;
        if (token == address(0)) {
            (ok,) = engine.call{value: fee}(abi.encodeWithSignature("payETH(uint8,bytes32)", uint8(2), ref));
        } else {
            (ok,) = token.call(abi.encodeWithSelector(0x095ea7b3, engine, fee));
            if (ok) (ok,) = engine.call(abi.encodeWithSignature("pay(uint8,uint256,bytes32)", uint8(2), fee, ref));
            (bool reset,) = token.call(abi.encodeWithSelector(0x095ea7b3, engine, 0));
            reset;
        }
        if (!ok) revert TransferFailed();
    }

    function _popcount(uint256 x) private pure returns (uint256 c) {
        for (; x != 0; x &= x - 1) ++c;
    }

    receive() external payable {}
}
