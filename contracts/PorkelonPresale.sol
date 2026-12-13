// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title PorkelonPresale
 * @notice Fixed-rate presale of the EXISTING Porkelon (PORK) token for native
 *         MATIC (POL) and USDT on Polygon, with instant delivery.
 *
 * @dev ALLOCATION MODEL — READ BEFORE DEPLOYING:
 *      This contract does NOT mint. It sells the existing PORK token
 *      (Polygon: 0xBA4284495CE3B8C029C2CBAbc821526464A93CA9) out of an
 *      allocation that the owner must transfer into this contract before
 *      (or during) the sale. Buys revert if the contract does not hold
 *      enough PORK to fill them. Unsold allocation is recoverable by the
 *      owner only after `endTime`.
 *
 *      All economics are constructor-configurable (nothing is hardcoded),
 *      so the same bytecode can be reused for later rounds. The values
 *      quoted to Erik as a starting point were:
 *        - maticRate:       100,000 PORK per 1 MATIC
 *        - usdtRate:        100,000 PORK per 1 USDT
 *        - cap:             500,000,000 PORK total for sale
 *        - min/max MATIC:   0.1 / 5 MATIC per transaction
 *        - per-wallet cap:  10,000,000 PORK
 *        - window:          30 days (startTime .. startTime + 30 days)
 *      WARNING: equal MATIC and USDT rates imply 1 MATIC = $1. Set both
 *      rates from the actual market price of MATIC at deploy time, or one
 *      of the two payment paths will be mispriced.
 *
 *      Decimal assumptions (fixed by design):
 *        - PORK: 18 decimals.
 *        - USDT: 6 decimals (Polygon bridged USDT
 *          0xc2132D05D31c914a87C6611C10748AEb04B58e8F).
 *        - MATIC: 18 decimals (native).
 *      Rates are expressed as WHOLE PORK per WHOLE payment token
 *      (e.g. maticRate = 100_000 means 1 MATIC buys 100,000 PORK).
 */
contract PorkelonPresale is Ownable2Step, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    /// @notice The existing PORK token being sold (18 decimals).
    IERC20 public immutable pork;
    /// @notice USDT accepted as payment (6 decimals).
    IERC20 public immutable usdt;
    /// @notice Destination for all MATIC/USDT proceeds. MUST be a plain
    ///         EOA (or a contract proven to accept native token): a wallet
    ///         that rejects MATIC reverts every buyWithMatic (audit L-1).
    address public wallet;

    /// @notice Whole PORK per 1 whole MATIC.
    uint256 public immutable maticRate;
    /// @notice Whole PORK per 1 whole USDT.
    uint256 public immutable usdtRate;
    /// @notice Maximum total PORK (18-dec units) sellable in this presale.
    uint256 public immutable cap;
    /// @notice Min/max MATIC per transaction (wei).
    uint256 public immutable minPurchaseMatic;
    uint256 public immutable maxPurchaseMatic;
    /// @notice Min/max USDT per transaction (6-dec units).
    uint256 public immutable minPurchaseUsdt;
    uint256 public immutable maxPurchaseUsdt;
    /// @notice Maximum PORK (18-dec units) a single wallet may buy in total.
    uint256 public immutable perWalletCap;

    /// @notice Sale window (unix seconds). Start can be pulled to "now"
    ///         by the owner via launchPresaleNow().
    uint256 public startTime;
    uint256 public immutable endTime;

    /// @notice Total PORK sold so far (18-dec units).
    uint256 public totalSold;
    /// @notice PORK bought per wallet (18-dec units).
    mapping(address => uint256) public purchased;

    event Purchased(
        address indexed buyer,
        uint256 maticAmount,
        uint256 usdtAmount,
        uint256 porkAmount
    );
    event WalletUpdated(address indexed oldWallet, address indexed newWallet);
    event PresaleLaunched(uint256 startTime);
    event UnsoldRecovered(address indexed to, uint256 amount);
    event StuckTokensWithdrawn(address indexed token, address indexed to, uint256 amount);

    /// @notice All presale economics, set once at deploy.
    struct Config {
        address pork; // Existing PORK token address.
        address usdt; // USDT token address (6 decimals).
        address wallet; // Funds destination for MATIC/USDT proceeds.
        uint256 maticRate; // Whole PORK per 1 MATIC (> 0).
        uint256 usdtRate; // Whole PORK per 1 USDT (> 0).
        uint256 cap; // Total PORK for sale, 18-dec units (> 0).
        uint256 minPurchaseMatic; // Min MATIC per buy, wei.
        uint256 maxPurchaseMatic; // Max MATIC per buy, wei (>= min).
        uint256 minPurchaseUsdt; // Min USDT per buy, 6-dec units.
        uint256 maxPurchaseUsdt; // Max USDT per buy, 6-dec units (>= min).
        uint256 perWalletCap; // Max PORK per wallet, 18-dec units (> 0).
        uint256 startTime; // Sale start, unix seconds.
        uint256 endTime; // Sale end, unix seconds (> start).
    }

    constructor(Config memory c) Ownable(msg.sender) {
        require(c.pork != address(0), "PorkelonPresale: zero PORK address");
        require(c.usdt != address(0), "PorkelonPresale: zero USDT address");
        require(c.wallet != address(0), "PorkelonPresale: zero wallet address");
        require(c.pork != c.usdt, "PorkelonPresale: PORK and USDT must differ");
        require(c.maticRate > 0, "PorkelonPresale: zero MATIC rate");
        require(c.usdtRate > 0, "PorkelonPresale: zero USDT rate");
        require(c.cap > 0, "PorkelonPresale: zero cap");
        require(c.perWalletCap > 0, "PorkelonPresale: zero per-wallet cap");
        require(
            c.perWalletCap <= c.cap,
            "PorkelonPresale: per-wallet cap exceeds total cap"
        );
        require(
            c.minPurchaseMatic > 0,
            "PorkelonPresale: zero min MATIC purchase"
        );
        require(
            c.minPurchaseUsdt > 0,
            "PorkelonPresale: zero min USDT purchase"
        );
        require(
            c.minPurchaseMatic <= c.maxPurchaseMatic,
            "PorkelonPresale: MATIC min > max"
        );
        require(
            c.minPurchaseUsdt <= c.maxPurchaseUsdt,
            "PorkelonPresale: USDT min > max"
        );
        require(c.startTime < c.endTime, "PorkelonPresale: start must be before end");

        pork = IERC20(c.pork);
        usdt = IERC20(c.usdt);
        wallet = c.wallet;
        maticRate = c.maticRate;
        usdtRate = c.usdtRate;
        cap = c.cap;
        minPurchaseMatic = c.minPurchaseMatic;
        maxPurchaseMatic = c.maxPurchaseMatic;
        minPurchaseUsdt = c.minPurchaseUsdt;
        maxPurchaseUsdt = c.maxPurchaseUsdt;
        perWalletCap = c.perWalletCap;
        startTime = c.startTime;
        endTime = c.endTime;
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice True only while a buy can actually fill: inside the sale
    ///         window, not paused, and holding enough sellable PORK for
    ///         at least one minimum-size buy (audit L-5).
    function isActive() external view returns (bool) {
        if (paused()) return false;
        if (block.timestamp < startTime || block.timestamp > endTime) {
            return false;
        }
        uint256 minFill = getPorkForMatic(minPurchaseMatic);
        uint256 minFillUsdt = getPorkForUsdt(minPurchaseUsdt);
        if (minFillUsdt < minFill) minFill = minFillUsdt;
        return sellable() >= minFill;
    }

    /// @notice PORK (18-dec units) that can actually still be sold: the
    ///         lesser of remaining cap and the allocation balance held.
    ///         Front-ends should display this, not remainingCap() alone.
    function sellable() public view returns (uint256) {
        uint256 headroom = cap - totalSold;
        uint256 balance = pork.balanceOf(address(this));
        return balance < headroom ? balance : headroom;
    }

    /// @notice PORK (18-dec units) received for `maticAmount` wei.
    /// @dev 1 MATIC (1e18 wei) * rate 100_000 = 1e23 units = 100,000 PORK.
    function getPorkForMatic(uint256 maticAmount) public view returns (uint256) {
        return maticAmount * maticRate;
    }

    /// @notice PORK (18-dec units) received for `usdtAmount` (6-dec units).
    /// @dev 1 USDT (1e6 units) * rate 100_000 * 1e12 = 1e23 units
    ///      = 100,000 PORK. The 1e12 bridges USDT's 6 decimals to
    ///      PORK's 18.
    function getPorkForUsdt(uint256 usdtAmount) public view returns (uint256) {
        return usdtAmount * usdtRate * 1e12;
    }

    /// @notice Cap headroom only (18-dec units). This is NOT the sellable
    ///         amount if the allocation is underfunded — see sellable().
    function remainingCap() external view returns (uint256) {
        return cap - totalSold;
    }

    // ------------------------------------------------------------------
    // Buying
    // ------------------------------------------------------------------

    /// @notice Buy PORK with native MATIC. PORK is delivered instantly;
    ///         the MATIC is forwarded to the funds wallet.
    function buyWithMatic() external payable nonReentrant whenNotPaused {
        require(msg.value >= minPurchaseMatic, "PorkelonPresale: below min MATIC");
        require(msg.value <= maxPurchaseMatic, "PorkelonPresale: above max MATIC");

        uint256 porkAmount = getPorkForMatic(msg.value);
        _recordPurchase(msg.sender, porkAmount);

        _deliverPork(msg.sender, porkAmount);

        (bool ok, ) = payable(wallet).call{value: msg.value}("");
        require(ok, "PorkelonPresale: MATIC forward failed");

        emit Purchased(msg.sender, msg.value, 0, porkAmount);
    }

    /// @notice Buy PORK with USDT (requires prior ERC20 approval).
    ///         USDT goes straight to the funds wallet; PORK is delivered
    ///         instantly.
    /// @param usdtAmount Amount of USDT in 6-decimal units.
    function buyWithUsdt(uint256 usdtAmount) external nonReentrant whenNotPaused {
        require(usdtAmount >= minPurchaseUsdt, "PorkelonPresale: below min USDT");
        require(usdtAmount <= maxPurchaseUsdt, "PorkelonPresale: above max USDT");

        uint256 porkAmount = getPorkForUsdt(usdtAmount);
        _recordPurchase(msg.sender, porkAmount);

        usdt.safeTransferFrom(msg.sender, wallet, usdtAmount);
        _deliverPork(msg.sender, porkAmount);

        emit Purchased(msg.sender, 0, usdtAmount, porkAmount);
    }

    /**
     * @dev Shared purchase checks + accounting. Runs before any token
     *      movement; a later transfer failure reverts the whole buy, so
     *      accounting can never drift from actual deliveries.
     *      Exact-fit only, no partial fills (audit L-4, accepted): a buy
     *      that overshoots cap/per-wallet/allocation reverts whole, so
     *      the buy UI must size orders to the remaining sellable amount.
     */
    function _recordPurchase(address buyer, uint256 porkAmount) internal {
        require(block.timestamp >= startTime, "PorkelonPresale: not started");
        require(block.timestamp <= endTime, "PorkelonPresale: ended");
        require(porkAmount > 0, "PorkelonPresale: zero PORK amount");
        require(
            purchased[buyer] + porkAmount <= perWalletCap,
            "PorkelonPresale: per-wallet cap exceeded"
        );
        require(
            totalSold + porkAmount <= cap,
            "PorkelonPresale: total cap exceeded"
        );
        require(
            pork.balanceOf(address(this)) >= porkAmount,
            "PorkelonPresale: insufficient PORK allocation"
        );

        purchased[buyer] += porkAmount;
        totalSold += porkAmount;
    }

    /**
     * @dev Deliver PORK and verify the buyer actually received the full
     *      quoted amount (audit M-1). If PORK ever becomes a fee-taking
     *      token (it sits behind an upgradeable proxy), a short delivery
     *      reverts the whole buy instead of silently shorting the buyer
     *      while events/accounting claim the full amount.
     */
    function _deliverPork(address buyer, uint256 porkAmount) internal {
        uint256 balanceBefore = pork.balanceOf(buyer);
        pork.safeTransfer(buyer, porkAmount);
        require(
            pork.balanceOf(buyer) - balanceBefore >= porkAmount,
            "PorkelonPresale: PORK delivery shortfall"
        );
    }

    // ------------------------------------------------------------------
    // Owner controls
    // ------------------------------------------------------------------

    /// @notice Start the sale immediately instead of waiting for startTime.
    /// @dev Launch-early only, once (audit L-2): cannot be called after
    ///      the sale has started, so startTime can never be reset
    ///      mid-sale. endTime is immutable and never moves.
    function launchPresaleNow() external onlyOwner {
        require(block.timestamp < startTime, "PorkelonPresale: already started");
        require(block.timestamp < endTime, "PorkelonPresale: already ended");
        startTime = block.timestamp;
        emit PresaleLaunched(startTime);
    }

    /// @notice Ownership transfer is two-step (Ownable2Step): the new
    ///         owner must call acceptOwnership(). Renouncing is disabled
    ///         (audit M-2) — it would trap the unsold allocation and,
    ///         if done while paused, halt buys permanently.
    function renounceOwnership() public view override onlyOwner {
        revert("PorkelonPresale: renounce disabled");
    }

    /// @notice Halt buys (e.g. incident response). Does not affect recovery.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Change where MATIC/USDT proceeds are forwarded.
    function setWallet(address newWallet) external onlyOwner {
        require(newWallet != address(0), "PorkelonPresale: zero wallet address");
        emit WalletUpdated(wallet, newWallet);
        wallet = newWallet;
    }

    /**
     * @notice After the sale ends, return the unsold PORK allocation to
     *         the owner. Cannot be called during the sale, so the owner
     *         can never pull the allocation out from under buyers.
     * @dev Sweeps the entire PORK balance (audit L-6, accepted): fund
     *      exactly the cap — overfunding and stray PORK transfers are
     *      locked until endTime and then swept to the owner.
     */
    function recoverUnsoldTokens() external onlyOwner nonReentrant {
        require(block.timestamp > endTime, "PorkelonPresale: sale not ended");
        uint256 amount = pork.balanceOf(address(this));
        require(amount > 0, "PorkelonPresale: nothing to recover");
        pork.safeTransfer(owner(), amount);
        emit UnsoldRecovered(owner(), amount);
    }

    /**
     * @notice Rescue non-PORK ERC20 tokens accidentally sent here.
     * @dev PORK itself is excluded — it is only recoverable after the
     *      sale via recoverUnsoldTokens().
     */
    function withdrawStuckTokens(address token) external onlyOwner nonReentrant {
        require(token != address(pork), "PorkelonPresale: use recoverUnsoldTokens");
        uint256 amount = IERC20(token).balanceOf(address(this));
        require(amount > 0, "PorkelonPresale: nothing to withdraw");
        IERC20(token).safeTransfer(owner(), amount);
        emit StuckTokensWithdrawn(token, owner(), amount);
    }
}
