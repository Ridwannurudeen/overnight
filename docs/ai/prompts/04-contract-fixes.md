# Brief: fix the OvernightRepo review findings

Work only in this folder (`packages/foundry`). Change `contracts/OvernightRepo.sol`, its test and
`OVERNIGHT-REPO.md`; leave `BillRepo.sol` and its tests alone. No commits, no broadcasts. Never open a
`.env` file; Forge loads one from its working folder, so run it from a temporary child folder as
`OVERNIGHT-REPO.md` describes, and remove that folder afterwards. Stop processes by PID only.

Write a failing test for each finding first, then fix it.

1. A loan whose debt is zero (for example a full partial repayment before the first interest day) stays
   open and can be liquidated at term, seizing all the collateral. No loan with zero debt may be
   liquidated, and the borrower must be able to get the hold back.
2. If nobody liquidates before the hold expires, the borrower can reclaim the bills while still owing,
   and both `repay` and `liquidate` then revert for ever. Keep the loan settleable: the borrower can
   still repay in cash after expiry, without the call depending on releasing an expired hold, and the
   outstanding principal total stays correct. State in the notes that a hold cannot secure a loan past
   its expiry, so liquidation must happen within the grace window.
3. If the guardian revokes a lender or lowers the cap between `createHoldByPartition` and
   `requestLoan`, the request reverts and the bills stay locked until the hold expires. Give the
   borrower a way to release a hold that names this contract as escrow and is neither reserved by a
   pending request nor used by a loan.
4. The tests approve `type(uint256).max`, which the Hedera Token Service rejects (amounts are int64).
   Approve bounded amounts in the tests and make the mock or a test fail on an oversized approval.

Deployed bytecode must stay under 24,576 bytes (22,957 before this change). Do not remove checks to
save space. Run the whole suite and the size check, and update the notes with the new numbers.
