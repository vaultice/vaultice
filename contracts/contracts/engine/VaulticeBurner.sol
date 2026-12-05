// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EngineAdmin, SafeTx, IERC20Min} from "./EngineBase.sol";

/// @notice Pons bonding curve (pre-graduation). Quote is ETH: quoteIn must equal msg.value.
interface IPonsCurve {
    function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) external payable returns (uint256);
}

interface IV3Pool {
    function token0() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external returns (int256 amount0, int256 amount1);
}

interface IWETH {
    function withdraw(uint256 amount) external;
}

/// @notice Read-only view of VaulticeFees used to label burns.
interface IFeesReleased {
    function released(address token, uint8 bucket) external view returns (uint256);
}

/// @title VaulticeBurner: the only place buyback money goes. It can only buy the Vaultice token and send it to 0x...dEaD.
/// @notice There is no withdraw function. Funds that arrive here leave only through:
///   - Path A, `burnViaCurve`: buy on the Pons bonding curve with ETH, recipient hard-wired to DEAD. The call must
///     raise DEAD's the Vaultice token balance by at least `minOut` (and by more than zero).
///   - Path B, `burnViaRouter`: an arbitrary call to the timelocked `router` (for after graduation, and for the USDG
///     bucket). The call must raise DEAD's the Vaultice token balance by at least `minOut` (> 0), may lower this contract's
///     `spendToken` balance by at most `spendAmount`, and must stay inside a per-token daily spend cap.
///   - `burnHeld`: the Vaultice token that lands here is sent to DEAD.
///
/// RESIDUAL RISK (read before choosing a keeper or a router):
///   - `minOut` is chosen by the caller. A careless or malicious keeper can buy at a poor price (e.g. minOut = 1 wei
///     and get sandwiched). The curve path has no daily cap; only the keeper choice limits it.
///   - For path B the checks are on balances, not on what the router did. A router that runs arbitrary commands
///     (Universal-Router style) can, inside one call, burn exactly `minOut` the Vaultice token and send the rest of the value of
///     `spendAmount` somewhere else (including to the keeper). The DEAD-balance check does NOT fully prevent this.
///     What bounds the loss is: the keeper is a single restricted address, the router is timelocked and public,
///     the daily cap per token is small, and keepers' minOut choices are visible on chain for every burn.
///   - If `keeper == address(0)` anyone may burn (with their own minOut); this is only reasonable for the curve path.
///     The admin can switch burning off at once with `disableKeeper()`; turning it back on takes the timelock.
contract VaulticeBurner is EngineAdmin {
    using SafeTx for address;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @notice Keeper value meaning "nobody may burn".
    address public constant KEEPER_DISABLED = address(1);

    uint8 public constant PATH_CURVE = 0;
    uint8 public constant PATH_ROUTER = 1;
    uint8 public constant PATH_HELD = 2;

    address public immutable vtoken;

    address public curve;  // Pons bonding curve (0 = path A off)
    address public router; // DEX router (0 = path B off)
    address public keeper; // 0 = anyone, KEEPER_DISABLED = nobody
    /// @notice VaulticeFees, used only to label burns; set once.
    address public fees;

    struct PendingAddress {
        address value;
        uint64 eta; // 0 = nothing queued
    }

    struct PendingCap {
        uint256 cap;
        uint64 eta; // 0 = nothing queued
    }

    PendingAddress public pendingCurve;
    PendingAddress public pendingRouter;
    PendingAddress public pendingKeeper;
    mapping(address => PendingCap) public pendingCap;
    address[] internal _capTokens; // tokens that ever had a cap queued (for renounce cleanup)
    mapping(address => bool) internal _capTokenSeen;

    /// @notice token => max spend per UTC day on the router path (0 = router path closed for that token)
    mapping(address => uint256) public dailyCap;
    /// @notice token => day index (timestamp / 1 days) => spent on the router path
    mapping(address => mapping(uint256 => uint256)) public spentOnDay;

    uint256 public totalEthSpent;
    uint256 public totalBurned;
    uint256 public burnCount;
    mapping(address => uint256) public totalSpent;      // per spend token, both paths
    mapping(address => uint256) public totalReceivedEth; // ETH received per sender

    error NotKeeper();
    error PathOff();
    error NotEnoughBurned();
    error OverspentToken();
    error OverDailyCap();
    error AlreadySet();
    error RouterCallFailed(bytes reason);

    event Burned(uint8 indexed path, address indexed spendToken, uint256 spent, uint256 tokenBurned, bytes32 txSourceNote);
    event Funded(address indexed from, uint256 amount);
    event CurveQueued(address curve, uint64 eta);
    event RouterQueued(address router, uint64 eta);
    event KeeperQueued(address keeper, uint64 eta);
    event CapQueued(address indexed token, uint256 cap, uint64 eta);
    event QueueCancelled(bytes32 what, address token);
    event CurveChanged(address curve);
    event RouterChanged(address router);
    event KeeperChanged(address keeper);
    event CapChanged(address indexed token, uint256 cap);
    event FeesSet(address fees);

    modifier onlyKeeper() {
        address k = keeper;
        if (k != address(0) && msg.sender != k) revert NotKeeper();
        _;
    }

    // ------------------------------------------------------------------ fee token (USDG) -> ETH, fixed at deploy
    /// @notice The fee token the engine collects (USDG) and the Uniswap v3 USDG/WETH pool used to turn it into ETH.
    address public immutable quote;
    address public immutable quotePool;
    address public immutable weth;
    bool private _inSwap;
    uint256 private _maxOwed;

    struct Launch {
        address router;     // DEX router for the token after it leaves the curve (0 = none yet)
        uint256 ethCap;     // daily ETH cap on the router path
        address quote;      // USDG
        address quotePool;  // Uniswap v3 USDG/WETH pool (0 = USDG buyback off)
        address weth;
        uint256 quoteCap;   // daily USDG cap on the USDG -> ETH path
    }

    event QuoteSold(uint256 quoteIn, uint256 ethOut);

    error NotPool();

    constructor(address admin_, address vtoken_, address curve_, address keeper_, Launch memory l) EngineAdmin(admin_) {
        if (vtoken_.code.length == 0) revert BadParam();
        vtoken = vtoken_;
        curve = curve_;
        keeper = keeper_;
        router = l.router;
        quote = l.quote;
        quotePool = l.quotePool;
        weth = l.weth;
        if (l.router != address(0)) { dailyCap[address(0)] = l.ethCap; emit RouterChanged(l.router); emit CapChanged(address(0), l.ethCap); }
        if (l.quotePool != address(0)) { dailyCap[l.quote] = l.quoteCap; emit CapChanged(l.quote, l.quoteCap); }
        emit CurveChanged(curve_);
        emit KeeperChanged(keeper_);
    }

    receive() external payable {
        if (msg.sender == weth) return; // WETH unwrap, not a funding
        totalReceivedEth[msg.sender] += msg.value;
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Turn `amountIn` USDG held here into ETH through the fixed Uniswap v3 pool. The ETH stays here and can
    ///         only leave through the burn paths. Must yield at least `minEthOut`; bounded by the daily USDG cap.
    function sellQuote(uint256 amountIn, uint256 minEthOut) external onlyKeeper nonReentrant returns (uint256 ethOut) {
        address pool = quotePool;
        if (pool == address(0)) revert PathOff();
        if (amountIn == 0 || amountIn > IERC20Min(quote).balanceOf(address(this))) revert BadParam();
        _useCap(quote, amountIn);
        bool zeroForOne = IV3Pool(pool).token0() == quote;
        uint256 ethBefore = address(this).balance;
        uint256 wethBefore = IERC20Min(weth).balanceOf(address(this));
        _inSwap = true;
        _maxOwed = amountIn;
        IV3Pool(pool).swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341, "");
        _inSwap = false;
        _maxOwed = 0;
        uint256 got = IERC20Min(weth).balanceOf(address(this)) - wethBefore;
        IWETH(weth).withdraw(got);
        ethOut = address(this).balance - ethBefore;
        if (ethOut == 0 || ethOut < minEthOut) revert NotEnoughBurned();
        totalSpent[quote] += amountIn;
        emit QuoteSold(amountIn, ethOut);
    }

    /// @dev Uniswap v3 pays out first, then asks for the input here. Only the fixed pool, only during sellQuote.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (msg.sender != quotePool || !_inSwap) revert NotPool();
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        if (owed > _maxOwed) revert OverspentToken();
        quote.send(msg.sender, owed);
    }

    // ------------------------------------------------------------------ burning

    /// @notice Path A: buy the Vaultice token on the Pons curve with `ethIn` of this contract's ETH, delivered straight to DEAD.
    function burnViaCurve(uint256 ethIn, uint256 minOut) external onlyKeeper nonReentrant returns (uint256 burned) {
        address c = curve;
        if (c == address(0)) revert PathOff();
        if (ethIn == 0 || ethIn > address(this).balance) revert BadParam();

        uint256 deadBefore = IERC20Min(vtoken).balanceOf(DEAD);
        uint256 ethBefore = address(this).balance;
        IPonsCurve(c).buy{value: ethIn}(ethIn, minOut, DEAD);
        burned = IERC20Min(vtoken).balanceOf(DEAD) - deadBefore;
        if (burned == 0 || burned < minOut) revert NotEnoughBurned();

        uint256 ethAfter = address(this).balance;
        uint256 spent = ethBefore > ethAfter ? ethBefore - ethAfter : 0; // a curve may refund part
        if (spent > ethIn) revert OverspentToken();

        _record(PATH_CURVE, address(0), spent, burned);
    }

    /// @notice Path B: call the timelocked router with `data`, spending at most `spendAmount` of `spendToken`
    ///         (address(0) = ETH, sent as msg.value; otherwise approved exactly and reset to 0 afterwards).
    /// @dev See the contract-level RESIDUAL RISK note: the checks bound the loss, they do not prove a fair price.
    function burnViaRouter(address spendToken, uint256 spendAmount, bytes calldata data, uint256 minOut)
        external
        onlyKeeper
        nonReentrant
        returns (uint256 burned)
    {
        address r = router;
        if (r == address(0)) revert PathOff();
        if (spendAmount == 0 || spendToken == vtoken) revert BadParam();

        uint256 deadBefore = IERC20Min(vtoken).balanceOf(DEAD);
        uint256 balBefore = spendToken.balanceOf(address(this));

        _callRouter(r, spendToken, spendAmount, data);

        burned = IERC20Min(vtoken).balanceOf(DEAD) - deadBefore;
        if (burned == 0 || burned < minOut) revert NotEnoughBurned();

        uint256 balAfter = spendToken.balanceOf(address(this));
        uint256 spent = balBefore > balAfter ? balBefore - balAfter : 0;
        if (spent > spendAmount) revert OverspentToken();

        _useCap(spendToken, spent);
        _record(PATH_ROUTER, spendToken, spent, burned);
    }

    function _callRouter(address r, address spendToken, uint256 spendAmount, bytes calldata data) internal {
        bool ok;
        bytes memory ret;
        if (spendToken == address(0)) {
            (ok, ret) = r.call{value: spendAmount}(data);
        } else {
            spendToken.approve(r, spendAmount);
            (ok, ret) = r.call(data);
            spendToken.approve(r, 0);
        }
        if (!ok) revert RouterCallFailed(ret);
    }

    function _useCap(address spendToken, uint256 spent) internal {
        uint256 day = block.timestamp / 1 days;
        uint256 dayTotal = spentOnDay[spendToken][day] + spent;
        if (dayTotal > dailyCap[spendToken]) revert OverDailyCap();
        spentOnDay[spendToken][day] = dayTotal;
    }

    /// @notice Send any the Vaultice token held by this contract to DEAD. Anyone may call.
    function burnHeld() external nonReentrant returns (uint256 burned) {
        uint256 bal = IERC20Min(vtoken).balanceOf(address(this));
        if (bal == 0) revert BadParam();
        uint256 deadBefore = IERC20Min(vtoken).balanceOf(DEAD);
        vtoken.send(DEAD, bal);
        burned = IERC20Min(vtoken).balanceOf(DEAD) - deadBefore;
        totalBurned += burned;
        burnCount++;
        emit Burned(PATH_HELD, vtoken, 0, burned, "HELD");
    }

    function _record(uint8 path, address spendToken, uint256 spent, uint256 burned) internal {
        totalSpent[spendToken] += spent;
        if (spendToken == address(0)) totalEthSpent += spent;
        totalBurned += burned;
        burnCount++;
        emit Burned(path, spendToken, spent, burned, _note(spendToken));
    }

    /// @dev "FEE_BUYBACK" when everything this burner has ever spent in `token` is covered by what VaulticeFees has
    ///      released to its buyback bucket in that token (cumulative check, read from the fees on chain);
    ///      "MIXED_FUNDS" when spending exceeds it (someone else also funded the burner); "UNATTRIBUTED" if no fees.
    function _note(address token) internal view returns (bytes32) {
        address t = fees;
        if (t == address(0)) return "UNATTRIBUTED";
        try IFeesReleased(t).released(token, 0) returns (uint256 r) {
            return r >= totalSpent[token] ? bytes32("FEE_BUYBACK") : bytes32("MIXED_FUNDS");
        } catch {
            return "UNATTRIBUTED";
        }
    }

    function spentToday(address token) external view returns (uint256) {
        return spentOnDay[token][block.timestamp / 1 days];
    }

    // ------------------------------------------------------------------ admin

    /// @notice Set the VaulticeFees address once (it only affects the label on Burned events).
    function setFees(address fees_) external onlyAdmin {
        if (fees != address(0)) revert AlreadySet();
        if (fees_.code.length == 0) revert BadParam();
        fees = fees_;
        emit FeesSet(fees_);
    }

    /// @notice Immediate: nobody can burn until a new keeper passes the timelock. Funds stay here.
    function disableKeeper() external onlyAdmin {
        keeper = KEEPER_DISABLED;
        emit KeeperChanged(KEEPER_DISABLED);
    }

    function queueCurve(address c) external onlyAdmin {
        pendingCurve = PendingAddress(c, _eta());
        emit CurveQueued(c, pendingCurve.eta);
    }

    function queueRouter(address r) external onlyAdmin {
        if (r == vtoken) revert BadParam();
        pendingRouter = PendingAddress(r, _eta());
        emit RouterQueued(r, pendingRouter.eta);
    }

    function queueKeeper(address k) external onlyAdmin {
        pendingKeeper = PendingAddress(k, _eta());
        emit KeeperQueued(k, pendingKeeper.eta);
    }

    /// @notice A lower (or equal) cap applies at once; a higher cap is queued for the timelock.
    function setDailyCap(address token, uint256 cap) external onlyAdmin {
        if (cap <= dailyCap[token]) {
            dailyCap[token] = cap;
            emit CapChanged(token, cap);
            return;
        }
        if (!_capTokenSeen[token]) { _capTokenSeen[token] = true; _capTokens.push(token); }
        pendingCap[token] = PendingCap(cap, _eta());
        emit CapQueued(token, cap, pendingCap[token].eta);
    }

    function cancelCurve() external onlyAdmin { _cancel(pendingCurve, "CURVE"); }
    function cancelRouter() external onlyAdmin { _cancel(pendingRouter, "ROUTER"); }
    function cancelKeeper() external onlyAdmin { _cancel(pendingKeeper, "KEEPER"); }

    function cancelDailyCap(address token) external onlyAdmin {
        if (pendingCap[token].eta == 0) revert NothingPending();
        delete pendingCap[token];
        emit QueueCancelled("CAP", token);
    }

    // anyone may execute once the timelock has passed
    function executeCurve() external { curve = _take(pendingCurve); emit CurveChanged(curve); }
    function executeRouter() external { router = _take(pendingRouter); emit RouterChanged(router); }
    function executeKeeper() external { keeper = _take(pendingKeeper); emit KeeperChanged(keeper); }

    function executeDailyCap(address token) external {
        PendingCap memory p = pendingCap[token];
        _ready(p.eta);
        delete pendingCap[token];
        dailyCap[token] = p.cap;
        emit CapChanged(token, p.cap);
    }

    function _take(PendingAddress storage p) internal returns (address v) {
        _ready(p.eta);
        v = p.value;
        delete p.value;
        delete p.eta;
    }

    function _cancel(PendingAddress storage p, bytes32 what) internal {
        if (p.eta == 0) revert NothingPending();
        delete p.value;
        delete p.eta;
        emit QueueCancelled(what, address(0));
    }

    function _dropPending() internal override {
        delete pendingCurve;
        delete pendingRouter;
        delete pendingKeeper;
        for (uint256 i = 0; i < _capTokens.length; i++) delete pendingCap[_capTokens[i]];
    }
}
