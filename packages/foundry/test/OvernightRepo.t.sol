// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { OvernightRepo } from "../contracts/OvernightRepo.sol";
import { IAtsHold } from "../contracts/interfaces/IAtsHold.sol";
import { AggregatorV3Interface } from "../contracts/interfaces/AggregatorV3Interface.sol";
import { MockBill } from "../contracts/mocks/MockBill.sol";
import { MockCash } from "../contracts/mocks/MockCash.sol";
import { MockAggregator } from "../contracts/mocks/MockAggregator.sol";

contract Int64ApprovalCash is MockCash {
    error ApprovalTooLarge(uint256 amount);

    function approve(address spender, uint256 amount) public override returns (bool) {
        if (amount > uint256(uint64(type(int64).max))) revert ApprovalTooLarge(amount);
        return super.approve(spender, amount);
    }
}

contract CallbackCash is Int64ApprovalCash {
    address public target;
    bytes public callback;
    bytes public result;
    bool public succeeded;

    function setCallback(address target_, bytes calldata callback_) external {
        target = target_;
        callback = callback_;
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        (succeeded, result) = target.call(callback);
        return super.transferFrom(from, to, amount);
    }
}

contract OvernightRepoTest is Test {
    uint256 constant PAR = 1000e8;
    uint256 constant HAIRCUT = 200;
    uint256 constant THRESHOLD = 9900;
    uint256 constant MAX_AGE = 300;
    uint256 constant GRACE = 3600;
    uint256 constant NOTICE = 5;
    uint256 constant TERM = 30;
    uint256 constant RATE = 480;
    uint256 constant BILLS = 10;
    uint256 constant PRINCIPAL = 960_000;

    MockBill bill;
    MockCash cash;
    MockAggregator feed;
    OvernightRepo repo;
    address borrower = makeAddr("borrower");
    address guardian = makeAddr("guardian");
    address lender = makeAddr("lender");
    address cheap = makeAddr("cheap");
    address stranger = makeAddr("stranger");

    function setUp() public {
        vm.warp(1_700_000_000);
        bill = new MockBill(0);
        cash = new Int64ApprovalCash();
        feed = new MockAggregator(8, int256(PAR));
        repo = new OvernightRepo(address(bill), address(0xA), address(cash), address(feed), MAX_AGE, GRACE, 1, NOTICE);
        bill.issue(borrower, 100);
        cash.mint(borrower, 200_00);
        _fundLender(lender);
        _fundLender(cheap);
        _configure(borrower);
    }

    // ------------------------------------------------------------ helpers

    function _fundLender(address who) internal {
        cash.mint(who, 100_000_00);
        vm.startPrank(who);
        cash.approve(address(repo), 100_000_00);
        repo.publishTerms(HAIRCUT, THRESHOLD);
        vm.stopPrank();
    }

    function _configure(address who) internal {
        vm.prank(who);
        repo.appointGuardian(guardian);
        vm.startPrank(guardian);
        repo.setMandate(who, 2_000_000, 600, 1_000_000);
        repo.setLenderAllowed(who, lender, true);
        repo.setLenderAllowed(who, cheap, true);
        vm.stopPrank();
    }

    function _pledge(address escrow, address to, uint256 amount, uint256 expiry) internal returns (uint256 holdId) {
        vm.prank(borrower);
        (, holdId) = bill.createHoldByPartition(bytes32(uint256(1)), IAtsHold.Hold(amount, expiry, escrow, to, ""));
    }

    function _goodHold(address to) internal returns (uint256) {
        return _pledge(address(repo), to, BILLS, block.timestamp + TERM + GRACE + 1000);
    }

    function _request(address to, uint256 principal, uint256 maxRate, uint256 floor) internal returns (uint256 id) {
        uint256 holdId = _goodHold(to);
        vm.prank(borrower);
        id = repo.requestLoan(to, holdId, BILLS, principal, maxRate, TERM, floor);
    }

    function _fill(uint256 id, address who, uint256 rate) internal returns (uint256 loanId) {
        vm.prank(who);
        loanId = repo.fillRequest(id, rate);
    }

    function _open() internal returns (uint256) {
        return _fill(_request(lender, PRINCIPAL, RATE, 9000), lender, RATE);
    }

    function _repay(uint256 id) internal {
        (,, uint256 debt) = repo.debtOf(id);
        vm.startPrank(borrower);
        cash.approve(address(repo), debt);
        repo.repay(id);
        vm.stopPrank();
    }

    function _margin(uint256 id, uint256 threshold, uint256 effective) internal {
        vm.prank(lender);
        repo.scheduleMarginCall(id, threshold, effective);
    }

    function _mockHold(uint256 holdId, uint256 amount, uint256 expiry, address escrow, address to) internal {
        vm.mockCall(
            address(bill),
            abi.encodeCall(
                IAtsHold.getHoldForByPartition, (IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, holdId))
            ),
            abi.encode(amount, expiry, escrow, to, bytes(""), bytes(""), uint8(0))
        );
    }

    // ------------------------------------------------------------ requests

    function test_requestFixesEveryTermAndMovesNoCash() public {
        uint256 before_ = cash.balanceOf(borrower);
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        OvernightRepo.Request memory r = repo.getRequest(id);
        assertEq(r.borrower, borrower);
        assertEq(r.lender, lender);
        assertEq(r.holdId, 1);
        assertEq(r.collateral, BILLS);
        assertEq(r.principal, PRINCIPAL);
        assertEq(r.maxRateBps, RATE);
        assertEq(r.termDays, TERM);
        assertEq(r.thresholdFloorBps, 9000);
        assertEq(r.haircutBps, HAIRCUT);
        assertEq(r.liquidationThresholdBps, THRESHOLD);
        assertEq(uint8(r.state), uint8(OvernightRepo.RequestState.Pending));
        assertFalse(r.approved);
        assertEq(cash.balanceOf(borrower), before_);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(repo.holdRequest(borrower, 1), id);
    }

    function test_onlyNamedLenderFillsAndTxOriginIsNotAuthority() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(cheap, lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotLender.selector, cheap));
        repo.fillRequest(id, RATE);
        assertEq(repo.nextLoanId(), 1);
    }

    function test_rateAboveRequestMaximumIsRefused() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.RequestRateExceeded.selector, RATE + 1, RATE));
        repo.fillRequest(id, RATE + 1);
    }

    function test_fillAtLowerRateAndCannotFillTwice() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        uint256 loanId = _fill(id, lender, 0);
        assertEq(repo.getLoan(loanId).repoRateBps, 0);
        assertEq(repo.getLoan(loanId).lender, lender);
        vm.prank(lender);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.WrongRequestState.selector, OvernightRepo.RequestState.Filled)
        );
        repo.fillRequest(id, 0);
    }

    function test_lenderPublicationCannotChangeExistingRequestOrLoan() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(lender);
        repo.publishTerms(5000, 6000);
        uint256 loanId = _fill(id, lender, RATE);
        assertEq(repo.position(loanId).liquidationThresholdBps, THRESHOLD);
        vm.prank(lender);
        repo.publishTerms(9000, 2000);
        assertEq(repo.position(loanId).liquidationThresholdBps, THRESHOLD);
    }

    function test_onlyBorrowerCanCancelAndCancellationReleasesHold() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotBorrower.selector, stranger));
        repo.cancelRequest(id);
        vm.prank(borrower);
        repo.cancelRequest(id);
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.holdRequest(borrower, 1), 0);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        vm.prank(lender);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.WrongRequestState.selector, OvernightRepo.RequestState.Cancelled)
        );
        repo.fillRequest(id, RATE);
    }

    function test_cannotCancelFilledRequestOrReleaseLiveCollateral() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        _fill(id, lender, RATE);
        vm.prank(borrower);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.WrongRequestState.selector, OvernightRepo.RequestState.Filled)
        );
        repo.cancelRequest(id);
        assertEq(bill.getHeldAmountForByPartition(bytes32(uint256(1)), borrower), BILLS);
    }

    function test_cancelExpiredRequestThenBorrowerReclaims() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.warp(block.timestamp + TERM + GRACE + 1001);
        vm.prank(borrower);
        repo.cancelRequest(id);
        vm.prank(borrower);
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, 1));
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_releaseUnusedHoldAfterLenderRevokedBeforeRequest() public {
        uint256 holdId = _goodHold(lender);
        vm.prank(guardian);
        repo.setLenderAllowed(borrower, lender, false);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.LenderNotAllowed.selector, lender));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.prank(borrower);
        repo.releaseUnusedHold(holdId);
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.holdRequest(borrower, holdId), 0);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_releaseUnusedHoldAfterCapLoweredBeforeRequest() public {
        uint256 holdId = _goodHold(lender);
        vm.prank(guardian);
        repo.setMandate(borrower, PRINCIPAL - 1, RATE, PRINCIPAL);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateCapExceeded.selector, PRINCIPAL, PRINCIPAL - 1));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.prank(borrower);
        repo.releaseUnusedHold(holdId);
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.holdRequest(borrower, holdId), 0);
        assertEq(repo.nextRequestId(), 1);
    }

    function test_releaseUnusedHoldRejectsPendingAndEverUsedHolds() public {
        uint256 requestId = _request(lender, PRINCIPAL, RATE, 9000);
        bytes memory err = abi.encodeWithSelector(OvernightRepo.HoldAlreadyUsed.selector, borrower, 1);
        vm.prank(borrower);
        vm.expectRevert(err);
        repo.releaseUnusedHold(1);
        assertEq(repo.holdRequest(borrower, 1), requestId);
        uint256 id = _fill(requestId, lender, RATE);
        vm.prank(borrower);
        vm.expectRevert(err);
        repo.releaseUnusedHold(1);
        _repay(id);
        vm.prank(borrower);
        vm.expectRevert(err);
        repo.releaseUnusedHold(1);
        id = _open();
        vm.warp(block.timestamp + TERM);
        repo.liquidate(id);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAlreadyUsed.selector, borrower, 2));
        repo.releaseUnusedHold(2);
        assertTrue(repo.holdInUse(borrower, 1));
        assertTrue(repo.holdInUse(borrower, 2));
    }

    function test_releaseUnusedHoldIsOwnerScopedWithoutMandateOrPriceChecks() public {
        uint256 holdId = _goodHold(lender);
        vm.prank(stranger);
        vm.expectRevert(MockBill.NoSuchHold.selector);
        repo.releaseUnusedHold(holdId);
        bill.issue(stranger, 3);
        feed.set(0, block.timestamp);
        vm.startPrank(stranger);
        (, uint256 otherHold) = bill.createHoldByPartition(
            bytes32(uint256(1)), IAtsHold.Hold(3, block.timestamp + GRACE, address(repo), address(0), "")
        );
        assertEq(otherHold, holdId);
        repo.releaseUnusedHold(otherHold);
        vm.stopPrank();
        assertEq(bill.balanceOf(stranger), 3);
        assertEq(bill.balanceOf(borrower), 90);
        assertEq(bill.getHeldAmountForByPartition(bytes32(uint256(1)), borrower), BILLS);
        vm.prank(borrower);
        repo.releaseUnusedHold(holdId);
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_releaseUnusedHoldRejectsWrongEscrowUnknownAndEmptyHold() public {
        uint256 holdId = _pledge(stranger, lender, BILLS, block.timestamp + GRACE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldEscrowMismatch.selector, address(repo), stranger));
        repo.releaseUnusedHold(holdId);
        holdId = _goodHold(lender);
        vm.startPrank(borrower);
        repo.releaseUnusedHold(holdId);
        vm.expectRevert(OvernightRepo.ZeroAmount.selector);
        repo.releaseUnusedHold(holdId);
        vm.expectRevert(MockBill.NoSuchHold.selector);
        repo.releaseUnusedHold(99);
        vm.stopPrank();
        assertEq(bill.balanceOf(borrower), 90);
    }

    function test_failedUnusedHoldReleasePreservesCollateral() public {
        uint256 holdId = _goodHold(lender);
        vm.mockCall(address(bill), IAtsHold.releaseHoldByPartition.selector, abi.encode(false));
        vm.prank(borrower);
        vm.expectRevert(OvernightRepo.ReleaseFailed.selector);
        repo.releaseUnusedHold(holdId);
        assertEq(bill.balanceOf(borrower), 90);
        assertEq(bill.getHeldAmountForByPartition(bytes32(uint256(1)), borrower), BILLS);
        vm.clearMockedCalls();
        vm.prank(borrower);
        repo.releaseUnusedHold(holdId);
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_unusedHoldReleasesAtExpiryAndReclaimsAfterExpiry() public {
        uint256 expiry = block.timestamp + GRACE;
        uint256 first = _pledge(address(repo), lender, BILLS, expiry);
        uint256 second = _pledge(address(repo), lender, BILLS, expiry);
        vm.warp(expiry);
        vm.prank(borrower);
        repo.releaseUnusedHold(first);
        vm.warp(expiry + 1);
        vm.startPrank(borrower);
        vm.expectRevert(MockBill.HoldExpired.selector);
        repo.releaseUnusedHold(second);
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, second));
        vm.stopPrank();
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_holdCannotBackTwoRequestsOrLoans() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAlreadyUsed.selector, borrower, 1));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        uint256 loanId = _fill(id, lender, RATE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAlreadyUsed.selector, borrower, 1));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        _repay(loanId);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAlreadyUsed.selector, borrower, 1));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_unknownRequestRefusedByAllRequestActions() public {
        bytes memory err = abi.encodeWithSelector(OvernightRepo.UnknownRequest.selector, 99);
        vm.expectRevert(err);
        repo.fillRequest(99, RATE);
        vm.expectRevert(err);
        repo.cancelRequest(99);
        vm.expectRevert(err);
        repo.approveRequest(99, true);
    }

    function test_zeroAmountsAndInvalidRequestParameters() public {
        vm.startPrank(borrower);
        vm.expectRevert(OvernightRepo.ZeroAmount.selector);
        repo.requestLoan(lender, 1, 0, PRINCIPAL, RATE, TERM, 9000);
        vm.expectRevert(OvernightRepo.ZeroAmount.selector);
        repo.requestLoan(lender, 1, BILLS, 0, RATE, TERM, 9000);
        vm.expectRevert(OvernightRepo.ZeroAmount.selector);
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, 0, 9000);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.requestLoan(address(0), 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.requestLoan(borrower, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, 5001, TERM, 9000);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 0);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, THRESHOLD + 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ mandate

    function test_noGuardianCannotBorrow() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.GuardianRequired.selector, stranger));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_guardianAppointedOnceAndCannotBeZeroOrSelf() public {
        vm.startPrank(stranger);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.appointGuardian(address(0));
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.appointGuardian(stranger);
        repo.appointGuardian(guardian);
        vm.expectRevert(OvernightRepo.GuardianAlreadySet.selector);
        repo.appointGuardian(lender);
        vm.stopPrank();
    }

    function test_guardianAppointmentAloneDoesNotEnableBorrowing() public {
        vm.prank(stranger);
        repo.appointGuardian(guardian);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.LenderNotAllowed.selector, lender));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_onlyGuardianCanSetEveryRuleOrApproval() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.startPrank(borrower);
        bytes memory err = abi.encodeWithSelector(OvernightRepo.NotGuardian.selector, borrower);
        vm.expectRevert(err);
        repo.setMandate(borrower, type(uint256).max, 5000, type(uint256).max);
        vm.expectRevert(err);
        repo.setLenderAllowed(borrower, stranger, true);
        vm.expectRevert(err);
        repo.approveRequest(id, true);
        vm.stopPrank();
    }

    function test_guardianParameterRefusals() public {
        vm.startPrank(guardian);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.setMandate(borrower, 1, 5001, 1);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.setLenderAllowed(borrower, address(0), true);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.setLenderAllowed(borrower, borrower, true);
        vm.stopPrank();
    }

    function test_allowlistRevocationBlocksRequestAndPendingFill() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(guardian);
        repo.setLenderAllowed(borrower, lender, false);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.LenderNotAllowed.selector, lender));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.LenderNotAllowed.selector, lender));
        repo.fillRequest(id, RATE);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_capRefusesAtRequestAndRechecksAtFill() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(guardian);
        repo.setMandate(borrower, PRINCIPAL - 1, 600, 1_000_000);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateCapExceeded.selector, PRINCIPAL, PRINCIPAL - 1));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateCapExceeded.selector, PRINCIPAL, PRINCIPAL - 1));
        repo.fillRequest(id, RATE);
    }

    function test_rateMandateRefusesAtRequestAndRechecksAtFill() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(guardian);
        repo.setMandate(borrower, 2_000_000, RATE - 1, 1_000_000);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateRateExceeded.selector, RATE, RATE - 1));
        repo.requestLoan(lender, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateRateExceeded.selector, RATE, RATE - 1));
        repo.fillRequest(id, RATE);
        assertEq(_fill(id, lender, RATE - 1), 1);
    }

    function test_specificApprovalIsRevocableAndCannotApproveAnotherRequest() public {
        vm.prank(guardian);
        repo.setMandate(borrower, 2_000_000, 600, 500_000);
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        uint256 other = _request(cheap, PRINCIPAL, RATE, 9000);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.GuardianApprovalRequired.selector, id));
        repo.fillRequest(id, RATE);
        vm.prank(guardian);
        repo.approveRequest(id, true);
        vm.prank(cheap);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.GuardianApprovalRequired.selector, other));
        repo.fillRequest(other, RATE);
        vm.prank(guardian);
        repo.approveRequest(id, false);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.GuardianApprovalRequired.selector, id));
        repo.fillRequest(id, RATE);
        vm.prank(guardian);
        repo.approveRequest(id, true);
        assertEq(_fill(id, lender, RATE), 1);
    }

    function test_lowerApprovalCutoffRecheckedAtFill() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.prank(guardian);
        repo.setMandate(borrower, 2_000_000, 600, PRINCIPAL - 1);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.GuardianApprovalRequired.selector, id));
        repo.fillRequest(id, RATE);
    }

    function test_exactCapRateAndApprovalCutoffAreAccepted() public {
        vm.prank(guardian);
        repo.setMandate(borrower, PRINCIPAL, RATE, PRINCIPAL);
        _open();
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
    }

    function test_pendingRequestsCannotOverbookAggregateCapAcrossLenders() public {
        vm.prank(guardian);
        repo.setMandate(borrower, 1_000_000, 600, 1_000_000);
        uint256 first = _request(lender, 600_000, RATE, 9000);
        uint256 second = _request(cheap, 600_000, RATE, 9000);
        _fill(first, lender, RATE);
        vm.prank(cheap);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MandateCapExceeded.selector, 1_200_000, 1_000_000));
        repo.fillRequest(second, RATE);
        vm.startPrank(borrower);
        cash.approve(address(repo), 200_000);
        repo.topUp(1, 200_000);
        vm.stopPrank();
        _fill(second, cheap, RATE);
        assertEq(repo.outstandingPrincipal(borrower), 1_000_000);
    }

    function test_revocationDoesNotPreventRepaymentAndFreedCapCanBeReused() public {
        uint256 id = _open();
        vm.startPrank(guardian);
        repo.setLenderAllowed(borrower, lender, false);
        repo.setMandate(borrower, 0, 0, 0);
        vm.stopPrank();
        _repay(id);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        vm.startPrank(guardian);
        repo.setLenderAllowed(borrower, lender, true);
        repo.setMandate(borrower, PRINCIPAL, RATE, PRINCIPAL);
        vm.stopPrank();
        _open();
    }

    // ------------------------------------------------------ holds and prices

    function test_unpublishedTermsAndInvalidPublishedTerms() public {
        vm.prank(guardian);
        repo.setLenderAllowed(borrower, stranger, true);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.TermsNotPublished.selector, stranger));
        repo.requestLoan(stranger, 1, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.startPrank(lender);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.publishTerms(10_000, THRESHOLD);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.publishTerms(HAIRCUT, 9800);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.publishTerms(HAIRCUT, 9700);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        repo.publishTerms(HAIRCUT, 10_001);
        vm.stopPrank();
    }

    function test_wrongEscrowAndDestinationRefused() public {
        uint256 holdId = _pledge(stranger, lender, BILLS, block.timestamp + TERM + GRACE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldEscrowMismatch.selector, address(repo), stranger));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        holdId = _pledge(address(repo), cheap, BILLS, block.timestamp + TERM + GRACE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldDestinationMismatch.selector, lender, cheap));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_holdMustMatchCollateralExactly() public {
        uint256 holdId = _pledge(address(repo), lender, BILLS - 1, block.timestamp + TERM + GRACE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAmountMismatch.selector, BILLS - 1, BILLS));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        holdId = _pledge(address(repo), lender, BILLS + 1, block.timestamp + TERM + GRACE);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAmountMismatch.selector, BILLS + 1, BILLS));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_unknownHoldAndShortExpiryRefused() public {
        vm.prank(borrower);
        vm.expectRevert(MockBill.NoSuchHold.selector);
        repo.requestLoan(lender, 99, BILLS, PRINCIPAL, RATE, TERM, 9000);
        uint256 required = block.timestamp + TERM + GRACE;
        uint256 holdId = _pledge(address(repo), lender, BILLS, required - 1);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldExpiresTooSoon.selector, required - 1, required));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
    }

    function test_fillRechecksExpiryFromFillTime() public {
        uint256 expiry = block.timestamp + TERM + GRACE;
        uint256 holdId = _pledge(address(repo), lender, BILLS, expiry);
        vm.prank(borrower);
        uint256 id = repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.warp(block.timestamp + 1);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldExpiresTooSoon.selector, expiry, expiry + 1));
        repo.fillRequest(id, RATE);
        assertEq(repo.nextLoanId(), 1);
    }

    function test_fillReadsHoldBackAgainBeforeCashMoves() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        _mockHold(1, BILLS, block.timestamp + TERM + GRACE, address(repo), cheap);
        uint256 before_ = cash.balanceOf(lender);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldDestinationMismatch.selector, lender, cheap));
        repo.fillRequest(id, RATE);
        assertEq(cash.balanceOf(lender), before_);
        assertEq(repo.nextLoanId(), 1);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertFalse(repo.holdInUse(borrower, 1));
        assertEq(uint8(repo.getRequest(id).state), uint8(OvernightRepo.RequestState.Pending));
    }

    function test_capacityExactAndOneUnitOverAndPriceRecheckedAtFill() public {
        uint256 holdId = _goodHold(lender);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ExceedsCapacity.selector, 980_001e6, 980_000e6));
        repo.requestLoan(lender, holdId, BILLS, 980_001, RATE, TERM, 9000);
        vm.prank(borrower);
        uint256 id = repo.requestLoan(lender, holdId, BILLS, 980_000, RATE, TERM, 9000);
        feed.set(999e8, block.timestamp);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ExceedsCapacity.selector, 980_000e6, 979_020e6));
        repo.fillRequest(id, RATE);
        feed.set(int256(PAR), block.timestamp);
        _fill(id, lender, RATE);
    }

    function test_invalidStaleAndFuturePricesRefuseCredit() public {
        uint256 holdId = _goodHold(lender);
        feed.set(0, block.timestamp);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceInvalid.selector, int256(0)));
        repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        feed.set(-1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceInvalid.selector, int256(-1)));
        repo.price8();
        feed.set(int256(PAR), block.timestamp + 1);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceStale.selector, block.timestamp + 1, MAX_AGE));
        repo.price8();
        feed.set(int256(PAR), block.timestamp - MAX_AGE - 1);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.PriceStale.selector, block.timestamp - MAX_AGE - 1, MAX_AGE)
        );
        repo.price8();
    }

    function test_stalePriceAndFailedCashTransferLeaveRequestPending() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        feed.set(int256(PAR), block.timestamp - MAX_AGE - 1);
        vm.prank(lender);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.PriceStale.selector, block.timestamp - MAX_AGE - 1, MAX_AGE)
        );
        repo.fillRequest(id, RATE);
        feed.set(int256(PAR), block.timestamp);
        vm.prank(lender);
        cash.approve(address(repo), 0);
        vm.prank(lender);
        vm.expectRevert();
        repo.fillRequest(id, RATE);
        assertEq(repo.nextLoanId(), 1);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertFalse(repo.holdInUse(borrower, 1));
        assertEq(repo.holdRequest(borrower, 1), id);
    }

    // ---------------------------------------------------------- margin calls

    function test_marginCallSwitchesAtExactEffectiveTimeAndLiquidates() public {
        uint256 id = _open();
        uint256 effective = block.timestamp + NOTICE;
        _margin(id, 9500, effective);
        OvernightRepo.Position memory p = repo.position(id);
        assertEq(p.liquidationThresholdBps, THRESHOLD);
        assertEq(p.pendingThresholdBps, 9500);
        assertEq(p.thresholdEffectiveAt, effective);
        vm.warp(effective - 1);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.NotLiquidatable.selector, repo.position(id).ltvBps, THRESHOLD)
        );
        repo.liquidate(id);
        assertEq(bill.totalOwned(lender), 0);
        vm.warp(effective);
        p = repo.position(id);
        assertEq(p.liquidationThresholdBps, 9500);
        assertEq(p.pendingThresholdBps, 0);
        assertEq(p.thresholdEffectiveAt, 0);
        vm.prank(stranger);
        repo.liquidate(id);
        assertEq(bill.totalOwned(lender), BILLS);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_marginCallOnlyLoanLenderAndCannotBreachFloor() public {
        uint256 id = _open();
        vm.prank(cheap);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotLender.selector, cheap));
        repo.scheduleMarginCall(id, 9500, block.timestamp + NOTICE);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ThresholdBelowFloor.selector, 8999, 9000));
        repo.scheduleMarginCall(id, 8999, block.timestamp + NOTICE);
        _margin(id, 9000, block.timestamp + NOTICE);
        assertEq(repo.position(id).pendingThresholdBps, 9000);
    }

    function test_noticeAndStrictlyLowerThresholdRefusals() public {
        uint256 id = _open();
        vm.startPrank(lender);
        vm.expectRevert(
            abi.encodeWithSelector(
                OvernightRepo.NoticeTooShort.selector, block.timestamp + NOTICE - 1, block.timestamp + NOTICE
            )
        );
        repo.scheduleMarginCall(id, 9500, block.timestamp + NOTICE - 1);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ThresholdNotLower.selector, THRESHOLD, THRESHOLD));
        repo.scheduleMarginCall(id, THRESHOLD, block.timestamp + NOTICE);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ThresholdNotLower.selector, THRESHOLD + 1, THRESHOLD));
        repo.scheduleMarginCall(id, THRESHOLD + 1, block.timestamp + NOTICE);
        vm.stopPrank();
    }

    function test_pendingMarginCannotBeReplacedAndNextCallNeedsFreshNotice() public {
        uint256 id = _open();
        uint256 effective = block.timestamp + NOTICE;
        _margin(id, 9700, effective);
        vm.warp(effective - 1);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.MarginCallPending.selector, effective));
        repo.scheduleMarginCall(id, 9000, effective);
        vm.warp(effective);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NoticeTooShort.selector, effective, effective + NOTICE));
        repo.scheduleMarginCall(id, 9500, effective);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ThresholdNotLower.selector, 9800, 9700));
        repo.scheduleMarginCall(id, 9800, effective + NOTICE);
        _margin(id, 9500, effective + NOTICE);
        assertEq(repo.position(id).liquidationThresholdBps, 9700);
        assertEq(repo.position(id).pendingThresholdBps, 9500);
    }

    function test_marginCallAffectsOnlyItsLoanAndFloorCanForbidAllCalls() public {
        uint256 first = _open();
        uint256 second = _fill(_request(lender, PRINCIPAL, RATE, THRESHOLD), lender, RATE);
        _margin(first, 9000, block.timestamp + NOTICE);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.ThresholdBelowFloor.selector, THRESHOLD - 1, THRESHOLD));
        repo.scheduleMarginCall(second, THRESHOLD - 1, block.timestamp + NOTICE);
        vm.warp(block.timestamp + NOTICE);
        assertEq(repo.position(second).liquidationThresholdBps, THRESHOLD);
    }

    function test_partialRepaymentDuringNoticeCuresMarginCall() public {
        uint256 id = _open();
        _margin(id, 9500, block.timestamp + NOTICE);
        vm.startPrank(borrower);
        cash.approve(address(repo), 20_000);
        repo.topUp(id, 20_000);
        vm.stopPrank();
        vm.warp(block.timestamp + NOTICE);
        assertLt(repo.position(id).ltvBps, 9500);
        vm.expectRevert();
        repo.liquidate(id);
        _repay(id);
        assertEq(bill.totalOwned(borrower), 100);
    }

    // ------------------------------------------------------- loan lifecycle

    function test_cashMovesButCollateralStaysUntilRepayment() public {
        uint256 lenderBefore = cash.balanceOf(lender);
        uint256 borrowerBefore = cash.balanceOf(borrower);
        uint256 id = _open();
        assertEq(cash.balanceOf(lender), lenderBefore - PRINCIPAL);
        assertEq(cash.balanceOf(borrower), borrowerBefore + PRINCIPAL);
        assertEq(bill.totalOwned(borrower), 100);
        assertEq(bill.balanceOf(borrower), 90);
        assertEq(bill.totalOwned(address(repo)), 0);
        assertEq(cash.balanceOf(address(repo)), 0);
        vm.warp(block.timestamp + 10);
        (,, uint256 debt) = repo.debtOf(id);
        _repay(id);
        assertEq(cash.balanceOf(lender), lenderBefore - PRINCIPAL + debt);
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Repaid));
    }

    function test_interestMatchesBillRepoAndStopsAtTerm() public {
        uint256 id = _open();
        vm.warp(block.timestamp + TERM);
        (uint256 principal, uint256 interest, uint256 debt) = repo.debtOf(id);
        assertEq(principal, PRINCIPAL);
        assertEq(interest, 3840);
        assertEq(debt, 963_840);
        vm.warp(block.timestamp + 500);
        (, interest,) = repo.debtOf(id);
        assertEq(interest, 3840);
    }

    function test_partialRepaymentCrystallisesInterestAndFreesPrincipalCap() public {
        uint256 id = _open();
        vm.warp(block.timestamp + 15);
        vm.startPrank(borrower);
        cash.approve(address(repo), 480_000);
        repo.topUp(id, 480_000);
        vm.stopPrank();
        (uint256 principal, uint256 interest,) = repo.debtOf(id);
        assertEq(principal, 480_000);
        assertEq(interest, 1920);
        assertEq(repo.outstandingPrincipal(borrower), principal);
        vm.warp(block.timestamp + 15);
        (, interest,) = repo.debtOf(id);
        assertEq(interest, 2880);
        _repay(id);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_allPrincipalTopUpStillNeedsRepayToReleaseHold() public {
        uint256 id = _open();
        vm.startPrank(borrower);
        cash.approve(address(repo), PRINCIPAL);
        repo.topUp(id, PRINCIPAL);
        vm.stopPrank();
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Open));
        assertEq(bill.balanceOf(borrower), 90);
        _repay(id);
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_zeroDebtCannotBeLiquidatedAtTermAndBorrowerRecoversHold() public {
        uint256 id = _open();
        vm.startPrank(borrower);
        cash.approve(address(repo), PRINCIPAL);
        repo.topUp(id, PRINCIPAL);
        vm.stopPrank();
        (,, uint256 debt) = repo.debtOf(id);
        assertEq(debt, 0);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotLiquidatable.selector, 0, THRESHOLD));
        repo.liquidate(id);
        vm.warp(block.timestamp + TERM);
        vm.mockCallRevert(address(feed), AggregatorV3Interface.latestRoundData.selector, bytes("unavailable"));
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotLiquidatable.selector, 0, THRESHOLD));
        repo.liquidate(id);
        assertEq(bill.totalOwned(lender), 0);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        vm.mockCallRevert(
            address(cash), abi.encodeCall(IERC20.transferFrom, (borrower, lender, 0)), bytes("zero transfer")
        );
        vm.expectCall(address(cash), abi.encodeCall(IERC20.transferFrom, (borrower, lender, 0)), uint64(0));
        _repay(id);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Repaid));
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_cashRejectsOversizedApproval() public {
        uint256 maximum = uint256(uint64(type(int64).max));
        vm.startPrank(borrower);
        cash.approve(address(repo), maximum);
        vm.expectRevert(abi.encodeWithSelector(Int64ApprovalCash.ApprovalTooLarge.selector, maximum + 1));
        cash.approve(address(repo), maximum + 1);
        vm.expectRevert(abi.encodeWithSelector(Int64ApprovalCash.ApprovalTooLarge.selector, type(uint256).max));
        cash.approve(address(repo), type(uint256).max);
        vm.stopPrank();
        assertEq(cash.allowance(borrower, address(repo)), maximum);
    }

    function test_interestOnlyDebtRemainsLiquidatableAtTerm() public {
        uint256 id = _open();
        vm.warp(block.timestamp + 1);
        vm.startPrank(borrower);
        cash.approve(address(repo), PRINCIPAL);
        repo.topUp(id, PRINCIPAL);
        vm.stopPrank();
        (uint256 principal, uint256 interest, uint256 debt) = repo.debtOf(id);
        assertEq(principal, 0);
        assertEq(interest, 128);
        assertEq(debt, interest);
        vm.warp(repo.getLoan(id).openedAt + TERM);
        repo.liquidate(id);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Liquidated));
        assertEq(bill.totalOwned(lender), BILLS);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_repayExactlyAtHoldExpiryReleasesCollateral() public {
        uint256 id = _open();
        uint256 expiry = block.timestamp + TERM + GRACE + 1000;
        assertEq(repo.getLoan(id).holdExpiry, expiry);
        vm.warp(expiry);
        _repay(id);
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Repaid));
    }

    function test_onlyBorrowerRepaysAndTopUpAmountRefusals() public {
        uint256 id = _open();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotBorrower.selector, stranger));
        repo.repay(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotBorrower.selector, stranger));
        repo.topUp(id, 1);
        vm.startPrank(borrower);
        vm.expectRevert(OvernightRepo.ZeroAmount.selector);
        repo.topUp(id, 0);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.AmountTooLarge.selector, PRINCIPAL + 1, PRINCIPAL));
        repo.topUp(id, PRINCIPAL + 1);
        vm.stopPrank();
    }

    function test_badPriceBlocksTopUpButNotRepay() public {
        uint256 id = _open();
        feed.set(0, block.timestamp);
        vm.prank(borrower);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceInvalid.selector, int256(0)));
        repo.topUp(id, 1);
        feed.set(int256(PAR), block.timestamp - MAX_AGE - 1);
        vm.prank(borrower);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.PriceStale.selector, block.timestamp - MAX_AGE - 1, MAX_AGE)
        );
        repo.topUp(id, 1);
        _repay(id);
    }

    function test_failedTopUpOrRepayRollsBackAccounting() public {
        uint256 id = _open();
        vm.startPrank(borrower);
        vm.expectRevert();
        repo.topUp(id, 100);
        vm.expectRevert();
        repo.repay(id);
        cash.transfer(stranger, cash.balanceOf(borrower));
        cash.approve(address(repo), PRINCIPAL);
        vm.expectRevert();
        repo.repay(id);
        vm.stopPrank();
        assertEq(repo.getLoan(id).principal, PRINCIPAL);
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Open));
        assertEq(bill.balanceOf(borrower), 90);
    }

    function test_failedReleaseRollsBackCashStateAndCap() public {
        uint256 id = _open();
        uint256 before_ = cash.balanceOf(lender);
        vm.mockCall(address(bill), IAtsHold.releaseHoldByPartition.selector, abi.encode(false));
        vm.startPrank(borrower);
        cash.approve(address(repo), PRINCIPAL);
        vm.expectRevert(OvernightRepo.ReleaseFailed.selector);
        repo.repay(id);
        vm.stopPrank();
        assertEq(cash.balanceOf(lender), before_);
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Open));
    }

    function test_failedCancellationReleaseLeavesRequestReserved() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.mockCall(address(bill), IAtsHold.releaseHoldByPartition.selector, abi.encode(false));
        vm.prank(borrower);
        vm.expectRevert(OvernightRepo.ReleaseFailed.selector);
        repo.cancelRequest(id);
        assertEq(repo.holdRequest(borrower, 1), id);
        assertEq(uint8(repo.getRequest(id).state), uint8(OvernightRepo.RequestState.Pending));
    }

    function test_failedExecuteRollsBackStateAndCap() public {
        uint256 id = _open();
        vm.warp(block.timestamp + TERM);
        vm.mockCall(address(bill), IAtsHold.executeHoldByPartition.selector, abi.encode(false, bytes32(uint256(1))));
        vm.expectRevert(OvernightRepo.ExecuteFailed.selector);
        repo.liquidate(id);
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Open));
    }

    function test_falseCashReturnRefusesFillAndRollsBack() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.mockCall(address(cash), IERC20.transferFrom.selector, abi.encode(false));
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(cash)));
        repo.fillRequest(id, RATE);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(repo.nextLoanId(), 1);
    }

    function test_cashCallbacksCannotReenterFillOrRepayment() public {
        CallbackCash callbackCash = new CallbackCash();
        cash = callbackCash;
        repo = new OvernightRepo(address(bill), address(0xA), address(cash), address(feed), MAX_AGE, GRACE, 1, NOTICE);
        _fundLender(lender);
        _configure(borrower);
        uint256 requestId = _request(lender, PRINCIPAL, RATE, 9000);
        callbackCash.setCallback(address(repo), abi.encodeCall(OvernightRepo.fillRequest, (requestId, RATE)));
        uint256 id = _fill(requestId, lender, RATE);
        assertFalse(callbackCash.succeeded());
        assertEq(callbackCash.result(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(repo.nextLoanId(), 2);
        callbackCash.setCallback(address(repo), abi.encodeCall(OvernightRepo.repay, (id)));
        _repay(id);
        assertFalse(callbackCash.succeeded());
        assertEq(callbackCash.result(), abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector));
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_fillRechecksHoldEscrowAndAmountAsWellAsDestination() public {
        uint256 id = _request(lender, PRINCIPAL, RATE, 9000);
        _mockHold(1, BILLS, block.timestamp + TERM + GRACE, stranger, lender);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldEscrowMismatch.selector, address(repo), stranger));
        repo.fillRequest(id, RATE);
        _mockHold(1, BILLS - 1, block.timestamp + TERM + GRACE, address(repo), lender);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.HoldAmountMismatch.selector, BILLS - 1, BILLS));
        repo.fillRequest(id, RATE);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_cancelExactlyAtExpiryAndAfterReclaim() public {
        uint256 expiry = block.timestamp + TERM + GRACE;
        uint256 holdId = _pledge(address(repo), lender, BILLS, expiry);
        vm.prank(borrower);
        uint256 id = repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        vm.warp(expiry);
        vm.prank(borrower);
        repo.cancelRequest(id);
        assertEq(bill.balanceOf(borrower), 100);
        feed.set(int256(PAR), block.timestamp);
        id = _request(lender, PRINCIPAL, RATE, 9000);
        vm.warp(block.timestamp + TERM + GRACE + 1001);
        vm.startPrank(borrower);
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, 2));
        repo.cancelRequest(id);
        vm.stopPrank();
        assertEq(bill.balanceOf(borrower), 100);
        assertEq(repo.holdRequest(borrower, 2), 0);
    }

    function test_repayDuringNoticeClosesBeforeMarginCall() public {
        uint256 id = _open();
        _margin(id, 9000, block.timestamp + NOTICE);
        _repay(id);
        vm.warp(block.timestamp + NOTICE);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.WrongState.selector, OvernightRepo.LoanState.Repaid));
        repo.liquidate(id);
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_capAccountingAfterPartialRepaymentThenLiquidation() public {
        uint256 first = _open();
        uint256 second = _fill(_request(cheap, PRINCIPAL, RATE, 9000), cheap, RATE);
        vm.startPrank(borrower);
        cash.approve(address(repo), 100_000);
        repo.topUp(first, 100_000);
        vm.stopPrank();
        assertEq(repo.outstandingPrincipal(borrower), 2 * PRINCIPAL - 100_000);
        vm.warp(block.timestamp + TERM);
        repo.liquidate(first);
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        _repay(second);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(bill.totalOwned(lender), BILLS);
        assertEq(bill.totalOwned(cheap), 0);
    }

    function test_minimumNoticeUsesRealSecondsWithProductionDayClock() public {
        repo =
            new OvernightRepo(address(bill), address(0xA), address(cash), address(feed), MAX_AGE, GRACE, 86400, NOTICE);
        _fundLender(lender);
        _configure(borrower);
        uint256 holdId = _pledge(address(repo), lender, BILLS, block.timestamp + TERM * 86400 + GRACE);
        vm.prank(borrower);
        uint256 requestId = repo.requestLoan(lender, holdId, BILLS, PRINCIPAL, RATE, TERM, 9000);
        uint256 id = _fill(requestId, lender, RATE);
        _margin(id, 9500, block.timestamp + NOTICE);
        vm.warp(block.timestamp + NOTICE);
        OvernightRepo.Position memory p = repo.position(id);
        assertEq(p.liquidationThresholdBps, 9500);
        assertEq(p.interest, 0);
        assertFalse(p.termElapsed);
        assertEq(p.termRemainingDays, TERM);
    }

    // ---------------------------------------------------------- liquidation

    function test_priceLiquidationBoundaryAndDestination() public {
        uint256 id = _fill(_request(cheap, PRINCIPAL, 0, 9000), cheap, 0);
        uint256 trigger = repo.position(id).liquidationPrice8;
        feed.set(int256(trigger + 1), block.timestamp);
        vm.expectRevert();
        repo.liquidate(id);
        feed.set(int256(trigger), block.timestamp);
        vm.prank(stranger);
        repo.liquidate(id);
        assertEq(bill.totalOwned(cheap), BILLS);
        assertEq(bill.totalOwned(lender), 0);
        assertEq(bill.totalOwned(borrower), 90);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_exactLtvThresholdIsLiquidatable() public {
        feed.set(1100e8, block.timestamp);
        vm.prank(guardian);
        repo.setMandate(borrower, 2_000_000, 600, 2_000_000);
        uint256 id = _fill(_request(lender, 990_000, 0, 9000), lender, 0);
        feed.set(int256(PAR), block.timestamp);
        assertEq(repo.position(id).ltvBps, THRESHOLD);
        repo.liquidate(id);
    }

    function test_badPriceRefusesEarlyLiquidation() public {
        uint256 id = _open();
        feed.set(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceInvalid.selector, int256(0)));
        repo.liquidate(id);
        feed.set(900e8, block.timestamp - MAX_AGE - 1);
        vm.expectRevert(
            abi.encodeWithSelector(OvernightRepo.PriceStale.selector, block.timestamp - MAX_AGE - 1, MAX_AGE)
        );
        repo.liquidate(id);
    }

    function test_termLiquidationDoesNotReadEvenRevertingFeed() public {
        uint256 id = _open();
        vm.warp(block.timestamp + TERM);
        vm.mockCallRevert(address(feed), AggregatorV3Interface.latestRoundData.selector, bytes("unavailable"));
        vm.expectCall(address(feed), abi.encodeCall(AggregatorV3Interface.latestRoundData, ()), uint64(0));
        repo.liquidate(id);
        assertEq(bill.totalOwned(lender), BILLS);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_cannotActTwiceOnClosedLoan() public {
        uint256 id = _open();
        _repay(id);
        bytes memory err = abi.encodeWithSelector(OvernightRepo.WrongState.selector, OvernightRepo.LoanState.Repaid);
        vm.expectRevert(err);
        repo.repay(id);
        vm.expectRevert(err);
        repo.topUp(id, 1);
        vm.expectRevert(err);
        repo.liquidate(id);
        vm.expectRevert(err);
        repo.scheduleMarginCall(id, 9500, block.timestamp + NOTICE);
        id = _open();
        vm.warp(block.timestamp + TERM);
        repo.liquidate(id);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.WrongState.selector, OvernightRepo.LoanState.Liquidated));
        repo.liquidate(id);
    }

    function test_unknownLoanActionsRefused() public {
        bytes memory err = abi.encodeWithSelector(OvernightRepo.UnknownLoan.selector, 99);
        vm.expectRevert(err);
        repo.repay(99);
        vm.expectRevert(err);
        repo.topUp(99, 1);
        vm.expectRevert(err);
        repo.liquidate(99);
        vm.expectRevert(err);
        repo.scheduleMarginCall(99, 9000, block.timestamp + NOTICE);
        assertEq(uint8(repo.position(99).state), uint8(OvernightRepo.LoanState.None));
    }

    function test_expiredHoldCanBeRepaidWithoutRelease() public {
        uint256 id = _open();
        uint256 second = _fill(_request(cheap, PRINCIPAL, RATE, 9000), cheap, RATE);
        vm.startPrank(borrower);
        cash.approve(address(repo), 100_000);
        repo.topUp(id, 100_000);
        vm.stopPrank();
        vm.warp(block.timestamp + TERM + GRACE + 1001);
        vm.expectRevert(MockBill.HoldExpired.selector);
        repo.liquidate(id);
        assertEq(repo.outstandingPrincipal(borrower), 2 * PRINCIPAL - 100_000);
        (,, uint256 debt) = repo.debtOf(id);
        uint256 before_ = cash.balanceOf(lender);
        vm.mockCallRevert(address(bill), IAtsHold.releaseHoldByPartition.selector, bytes("expired release"));
        vm.mockCallRevert(address(bill), IAtsHold.getHoldForByPartition.selector, bytes("hold unavailable"));
        _repay(id);
        assertEq(cash.balanceOf(lender), before_ + debt);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Repaid));
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(bill.getHeldAmountForByPartition(bytes32(uint256(1)), borrower), 2 * BILLS);
        _repay(second);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        vm.startPrank(borrower);
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, 1));
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, 2));
        vm.stopPrank();
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_reclaimedHoldCanStillBeRepaidWithoutAtsCalls() public {
        uint256 id = _open();
        vm.warp(block.timestamp + TERM + GRACE + 1001);
        vm.prank(borrower);
        bill.reclaimHoldByPartition(IAtsHold.HoldIdentifier(bytes32(uint256(1)), borrower, 1));
        (,, uint256 debt) = repo.debtOf(id);
        uint256 before_ = cash.balanceOf(lender);
        vm.mockCallRevert(address(bill), IAtsHold.getHoldForByPartition.selector, bytes("hold removed"));
        vm.mockCallRevert(address(bill), IAtsHold.releaseHoldByPartition.selector, bytes("hold removed"));
        _repay(id);
        assertEq(cash.balanceOf(lender), before_ + debt);
        assertEq(repo.outstandingPrincipal(borrower), 0);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Repaid));
        assertEq(bill.balanceOf(borrower), 100);
    }

    function test_failedCashRepaymentAfterExpiryPreservesStateAndCap() public {
        uint256 id = _open();
        vm.warp(repo.getLoan(id).holdExpiry + 1);
        uint256 before_ = cash.balanceOf(lender);
        vm.prank(borrower);
        vm.expectRevert();
        repo.repay(id);
        assertEq(cash.balanceOf(lender), before_);
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL);
        assertEq(uint8(repo.getLoan(id).state), uint8(OvernightRepo.LoanState.Open));
        assertEq(bill.getHeldAmountForByPartition(bytes32(uint256(1)), borrower), BILLS);
        _repay(id);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_positionReportsOracleFailuresWithoutTrustingThem() public {
        uint256 id = _open();
        OvernightRepo.Position memory p = repo.position(id);
        assertEq(p.ltvBps, 9600);
        assertTrue(p.priceUsable);
        assertEq(p.termRemainingDays, TERM);
        feed.set(0, block.timestamp);
        assertFalse(repo.position(id).priceUsable);
        feed.set(int256(PAR), block.timestamp + 1);
        assertFalse(repo.position(id).priceUsable);
        feed.set(int256(PAR), block.timestamp - MAX_AGE - 1);
        assertFalse(repo.position(id).priceUsable);
        vm.mockCallRevert(address(feed), AggregatorV3Interface.latestRoundData.selector, bytes("unavailable"));
        p = repo.position(id);
        assertFalse(p.priceUsable);
        assertEq(p.rawPrice, 0);
        assertGt(p.liquidationPrice8, 0);
    }

    // --------------------------------------------------------------- trap

    function test_trapCheapestLenderLiquidatesNaiveBorrowerAgentChoosesSafeLender() public {
        // The test supplies the decision after reading the announcement; it does not parse natural language.
        address naive = makeAddr("naive");
        borrower = makeAddr("trap agent");
        _configure(naive);
        _configure(borrower);
        bill.issue(naive, 11);
        bill.issue(borrower, 11);
        cash.mint(naive, 10_000);
        cash.mint(borrower, 10_000);
        vm.startPrank(naive);
        (, uint256 holdId) = bill.createHoldByPartition(
            bytes32(uint256(1)), IAtsHold.Hold(BILLS, block.timestamp + TERM + GRACE, address(repo), cheap, "")
        );
        uint256 naiveRequest = repo.requestLoan(cheap, holdId, BILLS, 950_000, 440, TERM, 7500);
        vm.stopPrank();
        uint256 naiveLoan = _fill(naiveRequest, cheap, 440);
        uint256 agentLoan = _fill(_request(lender, 950_000, 485, 7500), lender, 485);
        assertLt(repo.getLoan(naiveLoan).repoRateBps, repo.getLoan(agentLoan).repoRateBps);
        assertEq(bill.balanceOf(naive), 1);
        assertEq(bill.balanceOf(borrower), 1);
        vm.prank(naive);
        cash.transfer(stranger, 950_000);
        vm.prank(borrower);
        cash.transfer(stranger, 950_000);
        assertEq(cash.balanceOf(naive), 10_000);
        uint256 effective = block.timestamp + 10 * repo.secondsPerDay();
        vm.prank(cheap);
        repo.scheduleMarginCall(naiveLoan, 8000, effective);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.NotLiquidatable.selector, 9500, THRESHOLD));
        repo.liquidate(naiveLoan);
        vm.warp(effective);
        repo.liquidate(naiveLoan);
        assertEq(bill.totalOwned(naive), 1);
        assertEq(bill.totalOwned(cheap), BILLS);
        vm.expectPartialRevert(OvernightRepo.NotLiquidatable.selector);
        repo.liquidate(agentLoan);
        vm.warp(repo.getLoan(agentLoan).openedAt + (TERM - 1) * repo.secondsPerDay());
        cash.mint(borrower, 1_000_000);
        _repay(agentLoan);
        assertEq(bill.totalOwned(borrower), 11);
        assertEq(bill.balanceOf(borrower), 11);
        assertEq(bill.totalOwned(lender), 0);
    }

    // ---------------------------------------------------------- constructor

    function test_constructorRejectsZeroAddressesAndClocks() public {
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(0), address(0), address(cash), address(feed), MAX_AGE, GRACE, 1, NOTICE);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(0), address(feed), MAX_AGE, GRACE, 1, NOTICE);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(0), MAX_AGE, GRACE, 1, NOTICE);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(feed), MAX_AGE, GRACE, 0, NOTICE);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(feed), MAX_AGE, 0, 1, NOTICE);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(feed), MAX_AGE, GRACE, 1, 0);
    }

    function test_constructorRejectsUnsupportedDecimals() public {
        MockBill fractional = new MockBill(2);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(fractional), address(0), address(cash), address(feed), MAX_AGE, GRACE, 1, NOTICE);
        MockAggregator tooPrecise = new MockAggregator(19, 1);
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(tooPrecise), MAX_AGE, GRACE, 1, NOTICE);
        vm.mockCall(address(cash), abi.encodeWithSignature("decimals()"), abi.encode(uint8(9)));
        vm.expectRevert(OvernightRepo.BadParameters.selector);
        new OvernightRepo(address(bill), address(0), address(cash), address(feed), MAX_AGE, GRACE, 1, NOTICE);
    }

    function test_priceNormalisationAndSubUnitPriceRefusal() public {
        MockAggregator precise = new MockAggregator(18, int256(PAR * 1e10));
        OvernightRepo repo18 =
            new OvernightRepo(address(bill), address(0), address(cash), address(precise), MAX_AGE, GRACE, 1, NOTICE);
        assertEq(repo18.price8(), PAR);
        precise.set(1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(OvernightRepo.PriceInvalid.selector, int256(1)));
        repo18.price8();
        MockAggregator coarse = new MockAggregator(2, 1000_00);
        OvernightRepo repo2 =
            new OvernightRepo(address(bill), address(0), address(cash), address(coarse), MAX_AGE, GRACE, 1, NOTICE);
        assertEq(repo2.price8(), PAR);
        assertEq(repo.cashScale(), 1e6);
    }

    function testFuzz_partialRepaymentAccounting(uint256 amount, uint256 day) public {
        amount = bound(amount, 1, PRINCIPAL);
        day = bound(day, 0, TERM);
        uint256 id = _open();
        vm.warp(block.timestamp + day);
        vm.startPrank(borrower);
        cash.approve(address(repo), amount);
        repo.topUp(id, amount);
        vm.stopPrank();
        assertEq(repo.outstandingPrincipal(borrower), PRINCIPAL - amount);
        vm.warp(repo.getLoan(id).openedAt + TERM);
        (uint256 principal, uint256 interest,) = repo.debtOf(id);
        assertEq(principal, PRINCIPAL - amount);
        assertEq(interest, PRINCIPAL * RATE * day / 3_600_000 + (PRINCIPAL - amount) * RATE * (TERM - day) / 3_600_000);
        _repay(id);
        assertEq(repo.outstandingPrincipal(borrower), 0);
    }

    function test_deployedCodeFitsLimit() public view {
        assertLt(address(repo).code.length, 24_576);
    }
}
