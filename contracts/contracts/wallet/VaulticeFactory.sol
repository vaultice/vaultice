// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {VaulticeWallet, IMLDSA65Verifier, ISLHDSA128sVerifier} from "./VaulticeWallet.sol";
import {EngineAdmin, IERC20Min} from "../engine/EngineBase.sol";

/// @title VaulticeFactory: creates agent wallets and decides the fee on each payment.
/// @notice
///  - Wallets are EIP-1167 clones of one immutable implementation, at addresses fixed by their starting config.
///  - Fee: `feeBps` of each payment in a fee token (USDG and ETH), sent to `feeEngine`. Capped at 1% in code.
///    Payments in other tokens pay no fee.
///  - Holder quota: an owner holding at least `minHold` of the token gets `freePerDay` payments a day with no fee.
///  - Every fee setting changes only through the 2-day timelock (EngineAdmin). Lowering the fee applies at once.
///  - The factory can never move wallet funds: wallets only ask it for a fee figure and an address.
contract VaulticeFactory is EngineAdmin {
    uint16 public constant BPS = 10_000;
    uint16 public constant MAX_FEE_BPS = 100; // 1%

    address public immutable implementation;

    uint16 public feeBps = 50; // 0.5%
    address public feeEngine;
    address public token;      // the Vaultice token (0 until launch: no holder quota yet)
    uint256 public minHold;
    uint32 public freePerDay;
    mapping(address => bool) public feeToken; // USDG, ETH (address(0))

    mapping(address => bool) public isWallet;
    address[] internal _wallets;
    mapping(address => mapping(uint256 => uint32)) public freeUsed; // owner => day => free payments used

    struct PendingConfig {
        uint16 feeBps;
        address feeEngine;
        address token;
        uint256 minHold;
        uint32 freePerDay;
        uint64 eta;
    }
    PendingConfig public pendingConfig;

    struct PendingFeeToken { address token; bool on; uint64 eta; }
    PendingFeeToken public pendingFeeToken;

    event WalletCreated(address indexed wallet, address indexed owner, bytes32 pkHash, bytes32 recoveryKey);
    event KeyDataStored(address indexed data, uint256 length);
    event FeeCharged(address indexed wallet, address indexed owner, address indexed token, uint256 amount, uint256 fee, bool free);
    event ConfigQueued(uint16 feeBps, address feeEngine, address token, uint256 minHold, uint32 freePerDay, uint64 eta);
    event ConfigChanged(uint16 feeBps, address feeEngine, address token, uint256 minHold, uint32 freePerDay);
    event FeeTokenQueued(address token, bool on, uint64 eta);
    event FeeTokenSet(address token, bool on);

    error NotWallet();

    constructor(address admin_, IMLDSA65Verifier mldsa, ISLHDSA128sVerifier slhdsa, address feeEngine_, address usdg)
        EngineAdmin(admin_)
    {
        implementation = address(new VaulticeWallet(mldsa, slhdsa));
        feeEngine = feeEngine_;
        feeToken[address(0)] = true;
        if (usdg != address(0)) feeToken[usdg] = true;
        emit ConfigChanged(feeBps, feeEngine_, address(0), 0, 0);
    }

    // ------------------------------------------------------------------ fee hook (wallets only)

    function chargeFee(address owner, address tok, uint256 amount) external returns (uint256 fee, address engine) {
        if (!isWallet[msg.sender]) revert NotWallet();
        engine = feeEngine;
        if (!feeToken[tok] || feeBps == 0 || engine == address(0)) return (0, engine);
        if (_freeLeft(owner)) {
            freeUsed[owner][block.timestamp / 1 days]++;
            emit FeeCharged(msg.sender, owner, tok, amount, 0, true);
            return (0, engine);
        }
        fee = (amount * feeBps) / BPS;
        emit FeeCharged(msg.sender, owner, tok, amount, fee, false);
    }

    function quoteFee(address owner, address tok, uint256 amount) external view returns (uint256) {
        if (!feeToken[tok] || feeBps == 0 || feeEngine == address(0) || _freeLeft(owner)) return 0;
        return (amount * feeBps) / BPS;
    }

    function freeLeftToday(address owner) external view returns (uint256) {
        if (!_holds(owner)) return 0;
        uint32 used = freeUsed[owner][block.timestamp / 1 days];
        return used >= freePerDay ? 0 : freePerDay - used;
    }

    function _holds(address owner) internal view returns (bool) {
        address t = token;
        return t != address(0) && freePerDay != 0 && IERC20Min(t).balanceOf(owner) >= minHold;
    }

    function _freeLeft(address owner) internal view returns (bool) {
        return _holds(owner) && freeUsed[owner][block.timestamp / 1 days] < freePerDay;
    }

    // ------------------------------------------------------------------ wallets

    /// @notice Store bytes as contract code at an address derived from the data (same data, same address).
    function storeData(bytes calldata data) public returns (address a) {
        bytes memory init = abi.encodePacked(hex"61", uint16(data.length + 1), hex"80600a3d393df300", data);
        bytes32 salt = keccak256(data);
        a = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(init))))));
        if (a.code.length != 0) return a;
        assembly ("memory-safe") {
            a := create2(0, add(init, 32), mload(init), salt)
        }
        require(a != address(0), "store");
        emit KeyDataStored(a, data.length);
    }

    function dataAddress(bytes calldata data) external view returns (address) {
        bytes memory init = abi.encodePacked(hex"61", uint16(data.length + 1), hex"80600a3d393df300", data);
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), keccak256(data), keccak256(init))))));
    }

    /// @notice Store the agent key's data (A and B from sdk/mldsa65.js) and create the wallet in one transaction.
    function createWithKey(address owner, bytes calldata a, bytes calldata b, bytes32 pkHash, bytes32 recoveryKey, bytes32 salt)
        external
        returns (address wallet)
    {
        return _create(owner, VaulticeWallet.AgentKey(storeData(a), storeData(b), pkHash), recoveryKey, salt);
    }

    function create(address owner, VaulticeWallet.AgentKey calldata key, bytes32 recoveryKey, bytes32 salt) external returns (address) {
        return _create(owner, key, recoveryKey, salt);
    }

    function predict(address owner, bytes32 pkHash, bytes32 recoveryKey, bytes32 salt) external view returns (address) {
        return _predict(_salt(owner, pkHash, recoveryKey, salt));
    }

    function walletCount() external view returns (uint256) {
        return _wallets.length;
    }

    function wallets(uint256 from, uint256 count) external view returns (address[] memory out) {
        uint256 n = _wallets.length;
        if (from >= n) return out;
        if (from + count > n) count = n - from;
        out = new address[](count);
        for (uint256 i; i < count; ++i) out[i] = _wallets[from + i];
    }

    function _create(address owner, VaulticeWallet.AgentKey memory key, bytes32 recoveryKey, bytes32 salt) private returns (address w) {
        bytes32 s = _salt(owner, key.pkHash, recoveryKey, salt);
        w = _predict(s);
        if (w.code.length != 0) return w;
        bytes memory code = _initCode();
        assembly ("memory-safe") {
            w := create2(0, add(code, 32), mload(code), s)
        }
        require(w != address(0), "create2");
        VaulticeWallet(payable(w)).initialize(owner, key, recoveryKey, 2 days);
        isWallet[w] = true;
        _wallets.push(w);
        emit WalletCreated(w, owner, key.pkHash, recoveryKey);
    }

    function _salt(address owner, bytes32 pkHash, bytes32 recoveryKey, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(owner, pkHash, recoveryKey, salt));
    }

    function _initCode() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
    }

    function _predict(bytes32 s) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), s, keccak256(_initCode()))))));
    }

    // ------------------------------------------------------------------ timelocked config

    /// @notice Queue a new fee config. A pure fee cut (same everything else, lower feeBps) applies at once.
    function queueConfig(uint16 feeBps_, address feeEngine_, address token_, uint256 minHold_, uint32 freePerDay_) external onlyAdmin {
        if (feeBps_ > MAX_FEE_BPS) revert BadParam();
        if (feeBps_ < feeBps && feeEngine_ == feeEngine && token_ == token && minHold_ == minHold && freePerDay_ == freePerDay) {
            feeBps = feeBps_;
            emit ConfigChanged(feeBps_, feeEngine_, token_, minHold_, freePerDay_);
            return;
        }
        pendingConfig = PendingConfig(feeBps_, feeEngine_, token_, minHold_, freePerDay_, _eta());
        emit ConfigQueued(feeBps_, feeEngine_, token_, minHold_, freePerDay_, pendingConfig.eta);
    }

    /// @notice Before launch the factory runs with no fee engine (payments pay no fee). Once the engine exists the
    ///         admin sets it once, without the timelock. Any later change goes through queueConfig.
    function setFeeEngineOnce(address engine) external onlyAdmin {
        if (feeEngine != address(0) || engine.code.length == 0) revert BadParam();
        feeEngine = engine;
        emit ConfigChanged(feeBps, engine, token, minHold, freePerDay);
    }

    /// @notice At launch only: set the token and the holder quota once, without waiting for the timelock.
    ///         Any later change goes through queueConfig.
    function setTokenOnce(address token_, uint256 minHold_, uint32 freePerDay_) external onlyAdmin {
        if (token != address(0) || token_.code.length == 0) revert BadParam();
        token = token_;
        minHold = minHold_;
        freePerDay = freePerDay_;
        emit ConfigChanged(feeBps, feeEngine, token_, minHold_, freePerDay_);
    }

    function cancelConfig() external onlyAdmin {
        if (pendingConfig.eta == 0) revert NothingPending();
        delete pendingConfig;
    }

    function executeConfig() external {
        PendingConfig memory p = pendingConfig;
        _ready(p.eta);
        delete pendingConfig;
        feeBps = p.feeBps;
        feeEngine = p.feeEngine;
        token = p.token;
        minHold = p.minHold;
        freePerDay = p.freePerDay;
        emit ConfigChanged(p.feeBps, p.feeEngine, p.token, p.minHold, p.freePerDay);
    }

    function queueFeeToken(address tok, bool on) external onlyAdmin {
        pendingFeeToken = PendingFeeToken(tok, on, _eta());
        emit FeeTokenQueued(tok, on, pendingFeeToken.eta);
    }

    function executeFeeToken() external {
        PendingFeeToken memory p = pendingFeeToken;
        _ready(p.eta);
        delete pendingFeeToken;
        feeToken[p.token] = p.on;
        emit FeeTokenSet(p.token, p.on);
    }

    function _dropPending() internal override {
        delete pendingConfig;
        delete pendingFeeToken;
    }
}
