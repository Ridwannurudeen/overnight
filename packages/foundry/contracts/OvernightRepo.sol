// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC20Metadata } from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { AggregatorV3Interface } from "./interfaces/AggregatorV3Interface.sol";
import { IAtsHold } from "./interfaces/IAtsHold.sol";

/// @notice Borrower-requested repos against ATS holds, with independent lenders and a guardian mandate.
contract OvernightRepo is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum LoanState {
        None,
        Open,
        Repaid,
        Liquidated
    }
    enum RequestState {
        None,
        Pending,
        Filled,
        Cancelled
    }

    struct LenderTerms {
        uint256 haircutBps;
        uint256 liquidationThresholdBps;
        bool published;
    }

    struct Mandate {
        address guardian;
        uint256 principalCap;
        uint256 maxRateBps;
        uint256 approvalAbove;
    }

    struct Request {
        address borrower;
        address lender;
        uint256 holdId;
        uint256 collateral;
        uint256 principal;
        uint256 maxRateBps;
        uint256 termDays;
        uint256 thresholdFloorBps;
        uint256 haircutBps;
        uint256 liquidationThresholdBps;
        RequestState state;
        bool approved;
    }

    struct Loan {
        address borrower;
        address lender;
        uint256 collateral;
        uint256 holdId;
        uint256 holdExpiry;
        uint256 principal;
        uint256 accrued;
        uint256 accruedDay;
        uint256 repoRateBps;
        uint256 openedAt;
        uint256 termDays;
        uint256 openPrice8;
        uint256 thresholdFloorBps;
        uint256 liquidationThresholdBps;
        uint256 pendingThresholdBps;
        uint256 thresholdEffectiveAt;
        LoanState state;
    }

    struct Position {
        LoanState state;
        int256 rawPrice;
        uint256 updatedAt;
        bool priceUsable;
        uint256 value8;
        uint256 principal;
        uint256 interest;
        uint256 debt;
        uint256 ltvBps;
        uint256 liquidationPrice8;
        uint256 termRemainingDays;
        bool termElapsed;
        uint256 liquidationThresholdBps;
        uint256 pendingThresholdBps;
        uint256 thresholdEffectiveAt;
    }

    uint256 public constant BPS = 10_000;
    uint256 private constant YEAR_BPS = 360 * 10_000;
    uint256 public constant MAX_REPO_RATE_BPS = 5_000;
    bytes32 public constant PARTITION = bytes32(uint256(1));

    IAtsHold public immutable bill;
    address public immutable stablecoinProxy;
    IERC20 public immutable cash;
    AggregatorV3Interface public immutable feed;
    uint256 public immutable maxPriceAge;
    uint256 public immutable graceSeconds;
    uint256 public immutable secondsPerDay;
    uint256 public immutable minNoticeSeconds;
    uint8 public immutable feedDecimals;
    uint256 public immutable cashScale;

    uint256 public nextRequestId = 1;
    uint256 public nextLoanId = 1;
    mapping(address => LenderTerms) public lenderTerms;
    mapping(address => Mandate) public mandates;
    mapping(address => mapping(address => bool)) public lenderAllowed;
    mapping(address => uint256) public outstandingPrincipal;
    mapping(address => mapping(uint256 => uint256)) public holdRequest;
    mapping(address => mapping(uint256 => bool)) public holdInUse;
    mapping(uint256 => Request) private _requests;
    mapping(uint256 => Loan) private _loans;

    event TermsPublished(address indexed lender, uint256 haircutBps, uint256 liquidationThresholdBps);
    event GuardianAppointed(address indexed borrower, address indexed guardian);
    event MandateSet(address indexed borrower, uint256 principalCap, uint256 maxRateBps, uint256 approvalAbove);
    event LenderAllowed(address indexed borrower, address indexed lender, bool allowed);
    event RequestCreated(uint256 indexed requestId, address indexed borrower, address indexed lender);
    event RequestApproved(uint256 indexed requestId, bool approved);
    event RequestCancelled(uint256 indexed requestId);
    event LoanOpened(uint256 indexed loanId, uint256 indexed requestId, address indexed lender);
    event MarginCallScheduled(uint256 indexed loanId, uint256 thresholdBps, uint256 effectiveAt);
    event LoanRepaid(uint256 indexed loanId, uint256 paid);
    event LoanToppedUp(uint256 indexed loanId, uint256 amount, uint256 principalAfter);
    event LoanLiquidated(uint256 indexed loanId, bool byTerm);

    error NotLender(address caller);
    error NotBorrower(address caller);
    error NotGuardian(address caller);
    error GuardianAlreadySet();
    error GuardianRequired(address borrower);
    error LenderNotAllowed(address lender);
    error MandateCapExceeded(uint256 total, uint256 cap);
    error MandateRateExceeded(uint256 rate, uint256 maximum);
    error GuardianApprovalRequired(uint256 requestId);
    error TermsNotPublished(address lender);
    error UnknownRequest(uint256 requestId);
    error WrongRequestState(RequestState state);
    error RequestRateExceeded(uint256 rate, uint256 maximum);
    error UnknownLoan(uint256 loanId);
    error WrongState(LoanState state);
    error ZeroAmount();
    error BadParameters();
    error AmountTooLarge(uint256 amount, uint256 maximum);
    error HoldEscrowMismatch(address expected, address actual);
    error HoldDestinationMismatch(address expected, address actual);
    error HoldAmountMismatch(uint256 held, uint256 required);
    error HoldExpiresTooSoon(uint256 expiry, uint256 required);
    error HoldAlreadyUsed(address borrower, uint256 holdId);
    error ExceedsCapacity(uint256 requested8, uint256 capacity8);
    error PriceInvalid(int256 answer);
    error PriceStale(uint256 updatedAt, uint256 maxAge);
    error ThresholdBelowFloor(uint256 threshold, uint256 floor);
    error ThresholdNotLower(uint256 threshold, uint256 current);
    error NoticeTooShort(uint256 effectiveAt, uint256 earliest);
    error MarginCallPending(uint256 effectiveAt);
    error NotLiquidatable(uint256 ltvBps, uint256 thresholdBps);
    error ReleaseFailed();
    error ExecuteFailed();

    constructor(
        address bill_,
        address stablecoinProxy_,
        address cash_,
        address feed_,
        uint256 maxPriceAge_,
        uint256 graceSeconds_,
        uint256 secondsPerDay_,
        uint256 minNoticeSeconds_
    ) {
        if (
            bill_ == address(0) || cash_ == address(0) || feed_ == address(0) || secondsPerDay_ == 0
                || graceSeconds_ == 0 || minNoticeSeconds_ == 0
        ) revert BadParameters();
        uint8 cashDecimals = IERC20Metadata(cash_).decimals();
        uint8 feedDecimals_ = AggregatorV3Interface(feed_).decimals();
        if (IERC20Metadata(bill_).decimals() != 0 || cashDecimals > 8 || feedDecimals_ > 18) revert BadParameters();
        bill = IAtsHold(bill_);
        stablecoinProxy = stablecoinProxy_;
        cash = IERC20(cash_);
        feed = AggregatorV3Interface(feed_);
        maxPriceAge = maxPriceAge_;
        graceSeconds = graceSeconds_;
        secondsPerDay = secondsPerDay_;
        minNoticeSeconds = minNoticeSeconds_;
        feedDecimals = feedDecimals_;
        cashScale = 10 ** (8 - cashDecimals);
    }

    // -------------------------------------------------------------- policy

    function publishTerms(uint256 haircutBps, uint256 liquidationThresholdBps) external nonReentrant {
        // Equality would permit a loan to open exactly at its liquidation trigger.
        if (haircutBps >= BPS || liquidationThresholdBps <= BPS - haircutBps || liquidationThresholdBps > BPS) {
            revert BadParameters();
        }
        lenderTerms[msg.sender] = LenderTerms(haircutBps, liquidationThresholdBps, true);
        emit TermsPublished(msg.sender, haircutBps, liquidationThresholdBps);
    }

    function appointGuardian(address guardian) external nonReentrant {
        if (mandates[msg.sender].guardian != address(0)) revert GuardianAlreadySet();
        if (guardian == address(0) || guardian == msg.sender) revert BadParameters();
        mandates[msg.sender].guardian = guardian;
        emit GuardianAppointed(msg.sender, guardian);
    }

    function setMandate(address borrower, uint256 principalCap, uint256 maxRateBps, uint256 approvalAbove)
        external
        nonReentrant
    {
        Mandate storage m = mandates[borrower];
        if (msg.sender != m.guardian) revert NotGuardian(msg.sender);
        if (maxRateBps > MAX_REPO_RATE_BPS) revert BadParameters();
        m.principalCap = principalCap;
        m.maxRateBps = maxRateBps;
        m.approvalAbove = approvalAbove;
        emit MandateSet(borrower, principalCap, maxRateBps, approvalAbove);
    }

    function setLenderAllowed(address borrower, address lender, bool allowed) external nonReentrant {
        if (msg.sender != mandates[borrower].guardian) revert NotGuardian(msg.sender);
        if (lender == address(0) || lender == borrower) revert BadParameters();
        lenderAllowed[borrower][lender] = allowed;
        emit LenderAllowed(borrower, lender, allowed);
    }

    function approveRequest(uint256 requestId, bool approved) external nonReentrant {
        Request storage r = _pendingRequest(requestId);
        if (msg.sender != mandates[r.borrower].guardian) revert NotGuardian(msg.sender);
        r.approved = approved;
        emit RequestApproved(requestId, approved);
    }

    // ------------------------------------------------------------- requests

    function requestLoan(
        address lender,
        uint256 holdId,
        uint256 collateral,
        uint256 principalUnits,
        uint256 maxRateBps,
        uint256 termDays,
        uint256 thresholdFloorBps
    ) external nonReentrant returns (uint256 requestId) {
        if (collateral == 0 || principalUnits == 0 || termDays == 0) revert ZeroAmount();
        if (lender == address(0) || lender == msg.sender || maxRateBps > MAX_REPO_RATE_BPS) revert BadParameters();
        _checkMandate(msg.sender, lender, principalUnits, maxRateBps);
        LenderTerms memory t = lenderTerms[lender];
        if (!t.published) revert TermsNotPublished(lender);
        if (thresholdFloorBps == 0 || thresholdFloorBps > t.liquidationThresholdBps) revert BadParameters();
        if (holdInUse[msg.sender][holdId] || holdRequest[msg.sender][holdId] != 0) {
            revert HoldAlreadyUsed(msg.sender, holdId);
        }
        _verifyHold(msg.sender, lender, holdId, collateral, termDays);
        _checkCapacity(collateral, principalUnits, t.haircutBps);
        requestId = nextRequestId++;
        Request storage r = _requests[requestId];
        r.borrower = msg.sender;
        r.lender = lender;
        r.holdId = holdId;
        r.collateral = collateral;
        r.principal = principalUnits;
        r.maxRateBps = maxRateBps;
        r.termDays = termDays;
        r.thresholdFloorBps = thresholdFloorBps;
        r.haircutBps = t.haircutBps;
        r.liquidationThresholdBps = t.liquidationThresholdBps;
        r.state = RequestState.Pending;
        holdRequest[msg.sender][holdId] = requestId;
        emit RequestCreated(requestId, msg.sender, lender);
    }

    function cancelRequest(uint256 requestId) external nonReentrant {
        Request storage r = _pendingRequest(requestId);
        if (msg.sender != r.borrower) revert NotBorrower(msg.sender);
        r.state = RequestState.Cancelled;
        delete holdRequest[r.borrower][r.holdId];
        (, uint256 expiry,,,,,) = bill.getHoldForByPartition(IAtsHold.HoldIdentifier(PARTITION, r.borrower, r.holdId));
        // After expiry the borrower reclaims directly; ATS no longer lets escrow release it.
        if (block.timestamp <= expiry) {
            bool released =
                bill.releaseHoldByPartition(IAtsHold.HoldIdentifier(PARTITION, r.borrower, r.holdId), r.collateral);
            if (!released) revert ReleaseFailed();
        }
        emit RequestCancelled(requestId);
    }

    function releaseUnusedHold(uint256 holdId) external nonReentrant {
        if (holdInUse[msg.sender][holdId] || holdRequest[msg.sender][holdId] != 0) {
            revert HoldAlreadyUsed(msg.sender, holdId);
        }
        (uint256 amount,, address escrow,,,,) =
            bill.getHoldForByPartition(IAtsHold.HoldIdentifier(PARTITION, msg.sender, holdId));
        if (escrow != address(this)) revert HoldEscrowMismatch(address(this), escrow);
        if (amount == 0) revert ZeroAmount();
        bool released = bill.releaseHoldByPartition(IAtsHold.HoldIdentifier(PARTITION, msg.sender, holdId), amount);
        if (!released) revert ReleaseFailed();
    }

    function fillRequest(uint256 requestId, uint256 repoRateBps) external nonReentrant returns (uint256 loanId) {
        Request storage r = _pendingRequest(requestId);
        if (msg.sender != r.lender) revert NotLender(msg.sender);
        if (repoRateBps > r.maxRateBps) revert RequestRateExceeded(repoRateBps, r.maxRateBps);
        _checkMandate(r.borrower, r.lender, r.principal, repoRateBps);
        if (r.principal > mandates[r.borrower].approvalAbove && !r.approved) {
            revert GuardianApprovalRequired(requestId);
        }
        uint256 holdExpiry = _verifyHold(r.borrower, r.lender, r.holdId, r.collateral, r.termDays);
        uint256 price = _checkCapacity(r.collateral, r.principal, r.haircutBps);
        r.state = RequestState.Filled;
        holdInUse[r.borrower][r.holdId] = true;
        delete holdRequest[r.borrower][r.holdId];
        outstandingPrincipal[r.borrower] += r.principal;
        loanId = nextLoanId++;
        Loan storage l = _loans[loanId];
        l.borrower = r.borrower;
        l.lender = r.lender;
        l.collateral = r.collateral;
        l.holdId = r.holdId;
        l.holdExpiry = holdExpiry;
        l.principal = r.principal;
        l.repoRateBps = repoRateBps;
        l.openedAt = block.timestamp;
        l.termDays = r.termDays;
        l.openPrice8 = price;
        l.thresholdFloorBps = r.thresholdFloorBps;
        l.liquidationThresholdBps = r.liquidationThresholdBps;
        l.state = LoanState.Open;
        cash.safeTransferFrom(l.lender, l.borrower, l.principal);
        emit LoanOpened(loanId, requestId, l.lender);
    }

    // ------------------------------------------------------------- the loan

    function scheduleMarginCall(uint256 loanId, uint256 thresholdBps, uint256 effectiveAt) external nonReentrant {
        Loan storage l = _openLoan(loanId);
        if (msg.sender != l.lender) revert NotLender(msg.sender);
        if (l.thresholdEffectiveAt != 0) {
            if (block.timestamp < l.thresholdEffectiveAt) revert MarginCallPending(l.thresholdEffectiveAt);
            l.liquidationThresholdBps = l.pendingThresholdBps;
            l.pendingThresholdBps = 0;
            l.thresholdEffectiveAt = 0;
        }
        if (thresholdBps < l.thresholdFloorBps) revert ThresholdBelowFloor(thresholdBps, l.thresholdFloorBps);
        if (thresholdBps >= l.liquidationThresholdBps) {
            revert ThresholdNotLower(thresholdBps, l.liquidationThresholdBps);
        }
        uint256 earliest = block.timestamp + minNoticeSeconds;
        if (effectiveAt < earliest) revert NoticeTooShort(effectiveAt, earliest);
        l.pendingThresholdBps = thresholdBps;
        l.thresholdEffectiveAt = effectiveAt;
        emit MarginCallScheduled(loanId, thresholdBps, effectiveAt);
    }

    function repay(uint256 loanId) external nonReentrant {
        Loan storage l = _openLoan(loanId);
        if (msg.sender != l.borrower) revert NotBorrower(msg.sender);
        (,, uint256 debt) = debtOf(loanId);
        outstandingPrincipal[l.borrower] -= l.principal;
        l.state = LoanState.Repaid;
        if (debt != 0) cash.safeTransferFrom(l.borrower, l.lender, debt);
        if (block.timestamp <= l.holdExpiry) {
            bool released =
                bill.releaseHoldByPartition(IAtsHold.HoldIdentifier(PARTITION, l.borrower, l.holdId), l.collateral);
            if (!released) revert ReleaseFailed();
        }
        emit LoanRepaid(loanId, debt);
    }

    function topUp(uint256 loanId, uint256 amountUnits) external nonReentrant {
        Loan storage l = _openLoan(loanId);
        if (msg.sender != l.borrower) revert NotBorrower(msg.sender);
        if (amountUnits == 0) revert ZeroAmount();
        if (amountUnits > l.principal) revert AmountTooLarge(amountUnits, l.principal);
        price8();
        l.accrued += _interestSince(l);
        l.accruedDay = _dayIndex(l);
        l.principal -= amountUnits;
        outstandingPrincipal[l.borrower] -= amountUnits;
        cash.safeTransferFrom(l.borrower, l.lender, amountUnits);
        emit LoanToppedUp(loanId, amountUnits, l.principal);
    }

    function liquidate(uint256 loanId) external nonReentrant {
        Loan storage l = _openLoan(loanId);
        (,, uint256 debt) = debtOf(loanId);
        if (debt == 0) revert NotLiquidatable(0, _threshold(l));
        bool byTerm = block.timestamp >= l.openedAt + l.termDays * secondsPerDay;
        if (!byTerm) {
            uint256 value8 = price8() * l.collateral;
            uint256 threshold = _threshold(l);
            uint256 debt8 = debt * cashScale;
            if (debt8 * BPS < threshold * value8) {
                revert NotLiquidatable(_ceilDiv(debt8 * BPS, value8), threshold);
            }
        }
        outstandingPrincipal[l.borrower] -= l.principal;
        l.state = LoanState.Liquidated;
        (bool ok,) = bill.executeHoldByPartition(
            IAtsHold.HoldIdentifier(PARTITION, l.borrower, l.holdId), l.lender, l.collateral
        );
        if (!ok) revert ExecuteFailed();
        emit LoanLiquidated(loanId, byTerm);
    }

    // ------------------------------------------------------------------ views

    function getRequest(uint256 requestId) external view returns (Request memory) {
        return _requests[requestId];
    }

    function getLoan(uint256 loanId) external view returns (Loan memory) {
        return _loans[loanId];
    }

    function price8() public view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert PriceInvalid(answer);
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxPriceAge) {
            revert PriceStale(updatedAt, maxPriceAge);
        }
        uint256 price = _normalise(uint256(answer));
        if (price == 0) revert PriceInvalid(answer);
        return price;
    }

    function debtOf(uint256 loanId) public view returns (uint256 principal, uint256 interest, uint256 debt) {
        Loan storage l = _loans[loanId];
        principal = l.principal;
        interest = l.accrued + _interestSince(l);
        debt = principal + interest;
    }

    function position(uint256 loanId) external view returns (Position memory p) {
        Loan storage l = _loans[loanId];
        p.state = l.state;
        if (l.state == LoanState.None) return p;
        (p.principal, p.interest, p.debt) = debtOf(loanId);
        p.liquidationThresholdBps = _threshold(l);
        if (l.thresholdEffectiveAt > block.timestamp) {
            p.pendingThresholdBps = l.pendingThresholdBps;
            p.thresholdEffectiveAt = l.thresholdEffectiveAt;
        }
        p.liquidationPrice8 = (p.debt * cashScale * BPS) / (p.liquidationThresholdBps * l.collateral);
        uint256 end = l.openedAt + l.termDays * secondsPerDay;
        p.termElapsed = block.timestamp >= end;
        p.termRemainingDays = p.termElapsed ? 0 : (end - block.timestamp - 1) / secondsPerDay + 1;
        // A failed oracle read is deliberately represented as unusable, as in BillRepo.
        try feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            p.rawPrice = answer;
            p.updatedAt = updatedAt;
            if (answer > 0) {
                p.value8 = _normalise(uint256(answer)) * l.collateral;
                p.priceUsable =
                    p.value8 > 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxPriceAge;
                p.ltvBps = p.value8 == 0 ? type(uint256).max : _ceilDiv(p.debt * cashScale * BPS, p.value8);
            }
        } catch {
            p.priceUsable = false;
        }
    }

    // ------------------------------------------------------------- internals

    function _checkMandate(address borrower, address lender, uint256 principal, uint256 rate) private view {
        Mandate storage m = mandates[borrower];
        if (m.guardian == address(0)) revert GuardianRequired(borrower);
        if (!lenderAllowed[borrower][lender]) revert LenderNotAllowed(lender);
        uint256 total = outstandingPrincipal[borrower] + principal;
        if (total > m.principalCap) revert MandateCapExceeded(total, m.principalCap);
        if (rate > m.maxRateBps) revert MandateRateExceeded(rate, m.maxRateBps);
    }

    function _pendingRequest(uint256 requestId) private view returns (Request storage r) {
        r = _requests[requestId];
        if (r.state == RequestState.None) revert UnknownRequest(requestId);
        if (r.state != RequestState.Pending) revert WrongRequestState(r.state);
    }

    function _openLoan(uint256 loanId) private view returns (Loan storage l) {
        l = _loans[loanId];
        if (l.state == LoanState.None) revert UnknownLoan(loanId);
        if (l.state != LoanState.Open) revert WrongState(l.state);
    }

    function _verifyHold(address borrower, address lender, uint256 holdId, uint256 collateral, uint256 termDays)
        private
        view
        returns (uint256)
    {
        (uint256 amount, uint256 expiry, address escrow, address destination,,,) =
            bill.getHoldForByPartition(IAtsHold.HoldIdentifier(PARTITION, borrower, holdId));
        if (escrow != address(this)) revert HoldEscrowMismatch(address(this), escrow);
        if (destination != lender) revert HoldDestinationMismatch(lender, destination);
        if (amount != collateral) revert HoldAmountMismatch(amount, collateral);
        uint256 required = block.timestamp + termDays * secondsPerDay + graceSeconds;
        if (expiry < required) revert HoldExpiresTooSoon(expiry, required);
        return expiry;
    }

    function _checkCapacity(uint256 collateral, uint256 principal, uint256 haircut)
        private
        view
        returns (uint256 price)
    {
        price = price8();
        uint256 capacity8 = (price * collateral * (BPS - haircut)) / BPS;
        uint256 requested8 = principal * cashScale;
        if (requested8 > capacity8) revert ExceedsCapacity(requested8, capacity8);
    }

    function _threshold(Loan storage l) private view returns (uint256) {
        return l.thresholdEffectiveAt != 0 && block.timestamp >= l.thresholdEffectiveAt
            ? l.pendingThresholdBps
            : l.liquidationThresholdBps;
    }

    function _normalise(uint256 answer) private view returns (uint256) {
        if (feedDecimals == 8) return answer;
        if (feedDecimals < 8) return answer * 10 ** (8 - feedDecimals);
        return answer / 10 ** (feedDecimals - 8);
    }

    function _dayIndex(Loan storage l) private view returns (uint256) {
        uint256 elapsedDays = (block.timestamp - l.openedAt) / secondsPerDay;
        return elapsedDays > l.termDays ? l.termDays : elapsedDays;
    }

    function _interestSince(Loan storage l) private view returns (uint256) {
        if (l.state != LoanState.Open) return 0;
        return (l.principal * l.repoRateBps * (_dayIndex(l) - l.accruedDay)) / YEAR_BPS;
    }

    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
