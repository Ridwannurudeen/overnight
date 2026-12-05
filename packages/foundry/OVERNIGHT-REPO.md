# OvernightRepo

`contracts/OvernightRepo.sol` is a separate multi-lender repo. `contracts/BillRepo.sol`, its tests, the existing mocks, dependencies and Foundry configuration are unchanged.

The borrower requests credit first. Only the named lender can fill the immutable request. The bill remains in the borrower's ATS account under a hold; this contract never takes custody. Cash transfers go directly between that loan's lender and borrower. Only objective price or term liquidation executes the hold to its fixed lender destination.

## Verification

Verified locally with Forge 1.7.1 and Solc 0.8.35, using the package's default unoptimized configuration:

- Whole suite: **142 passed, 0 failed, 1 skipped**, including **83 OvernightRepo tests** and 256 fuzz cases for partial repayment accounting. The existing Hedera-only HTS creator setup skips on the local chain.
- OvernightRepo deployed bytecode: **24,165 bytes**, leaving **411 bytes** below 24,576 (up **1,208 bytes** from 22,957). A test also asserts the actual deployed code length. No checks were removed or optimizer settings changed.
- `forge build --sizes` compiles successfully but exits 1 because the starter's test-only `HtsSystemContract` (61,082 bytes) and `HtsSystemContractJson` (100,769 bytes) exceed the limit. The reported error is `some contracts exceed the runtime size limit (EIP-170: 24576 bytes)`. OvernightRepo passes the limit without optimizer changes. `forge build --sizes --skip test --skip script` exits 0.
- Existing dependency warnings concern the future `error` keyword in forge-std. Forge lint also reports timestamp comparisons and signed-to-unsigned price casts; the contract deliberately uses timestamps for notice/term/price age and checks price positivity before those casts.
- Before the review fixes, six new regression tests failed against the original implementation, covering all four findings. They now pass, alongside tests for interest-only debt, repayment exactly at and after expiry, repayment after reclaim with unavailable hold records, late cash failure rollback, owner-scoped unused holds, protected pending/consumed holds, and failed hold release. Existing mandate, notice, reentrancy, accounting and trap coverage remains.
- The cash mock local to `test/OvernightRepo.t.sol` rejects approvals above `type(int64).max`, including `type(uint256).max`. Normal approvals use the lender's funded amount or the borrower's payment amount; a boundary test accepts the signed maximum and rejects larger values. Shared mocks and BillRepo tests are unchanged.

All tests are local; no deployment or network broadcast was performed. The trap test supplies an already-made lender selection. It proves the contract consequences, not an agent's ability to read an announcement or make the decision.

### Reproducing without dotenv loading

Forge's startup loads `.env` from its working directory and detected project root, even before processing ordinary commands. This behavior was verified in the [source matching the installed Forge commit](https://github.com/foundry-rs/foundry/blob/4072e48705af9d93e3c0f6e29e93b5e9a40caed8/crates/cli/src/utils/mod.rs#L155-L183). Initial version/help probes ran before this was discovered; no secret values were displayed. Subsequent builds, formatting and tests ran from a temporary child directory with its own `foundry.toml`, with the real package selected through `--root ..`. The child directory was removed afterward.

From this package in PowerShell, the same isolation can be reproduced as follows. The temporary directory must be new and contain no dotenv file:

```powershell
New-Item -ItemType Directory -Path '.forge-run' -ErrorAction Stop | Out-Null
Set-Content -LiteralPath '.forge-run/foundry.toml' -Value '[profile.default]' -Encoding ascii
Push-Location '.forge-run'
& 'C:/Users/gudma/.foundry/bin/forge.exe' test --root '..' --offline --summary
& 'C:/Users/gudma/.foundry/bin/forge.exe' build --root '..' --offline --sizes
# The preceding full size command reports the oversized fork emulators.
& 'C:/Users/gudma/.foundry/bin/forge.exe' build --root '..' --offline --sizes --skip test --skip script
Pop-Location
Remove-Item -LiteralPath '.forge-run/foundry.toml'
Remove-Item -LiteralPath '.forge-run'
```

## Mandate boundaries and inherited behavior

The borrower appoints one nonzero guardian distinct from the borrower address; appointment cannot be changed. Configure this before handing the agent its key. The contract cannot prove that a guardian is human or independently controlled, nor stop an already-compromised, unconfigured borrower from appointing an attacker-controlled address. Losing the guardian key has no recovery path.

Only that guardian can allow or revoke lenders, set the total outstanding principal cap, set the rate ceiling, set the per-request approval cutoff, or grant/revoke a specific request's approval. Guardian approval never bypasses the allowlist, cap or rate ceiling. The cap counts remaining principal on open loans across all lenders; interest and pending requests do not consume it. Filling a pending request checks it again atomically. A zero cap stops new credit, including pending fills. Tightening policy does not change existing loan terms or prevent repayment.

Approval is required only when principal is **strictly greater** than `approvalAbove`. Zero therefore requires approval for every positive request. Approval covers that immutable request, including its maximum rate and floor; the lender can fill below its maximum. The cutoff is per request, so several smaller requests can avoid individual approval while still consuming the aggregate cap. There is no cumulative lifetime borrowing limit.

**The borrower's key still owns the bills and can create holds outside this contract.** The mandate does not control direct ATS transfers, sales, other escrows, other repo deployments, spending received cash, the choice of collateral/term/floor within an allowed request, or deliberate default. It does not protect against a compromised guardian, privileged token administrators, or a false but fresh oracle price. `stablecoinProxy` is informational, as in BillRepo; cash moves through the configured ERC-20/HTS cash address. This assumes a trusted cash token with exact transfers, not a fee-on-transfer or rebasing token.

BillRepo's 360-day simple interest convention is preserved: whole `secondsPerDay` intervals, capped at the loan term. Partial repayment crystallizes earned interest and reduces future principal accrual, with each crystallization rounded down to cash units. `topUp` requires a usable price; full `repay` does not. Paying the entire principal through `topUp` still leaves the loan open, with its hold and any accrued interest. Call `repay` to settle and release a live hold, even if debt is zero. Zero-debt loans cannot be liquidated, including at term, and their repayment skips the zero cash transfer. Zero principal with unpaid accrued interest still permits liquidation. Closed loans retain historical accounting fields, so `debtOf` is not an outstanding-balance getter after closure; check state and use `outstandingPrincipal` for the mandate aggregate.

**A hold cannot secure a loan past its expiry.** A hold must cover the full term plus positive grace **from fill time**. If still unpaid at term, a keeper must liquidate within the grace window, before the hold expires; grace does not extend or renew the hold. After expiry, the token can reject both release and execute and the borrower can reclaim directly while still owing cash. This collateral risk requires keeper liveness or different ATS custody/hold semantics.

Cash settlement remains available after expiry, whether or not the borrower has reclaimed. Fill saves the verified expiry in `Loan.holdExpiry`; `repay` releases the hold only at or before that timestamp. After it, repayment makes no ATS read or release call, pays the lender, marks the loan repaid, and removes only its remaining principal from the aggregate. Until successful settlement, outstanding principal stays counted. Failed cash transfers still roll back settlement; live-hold release failures still roll back both cash and accounting. Expired collateral must be reclaimed separately through ATS.

## Design changes and why

1. **Separate contract instead of inheritance.** BillRepo's lender is immutable and its loan storage/helpers are private. Copying its established flow keeps the original contract and tests untouched and avoids an unusable inherited single-lender entry point.
2. **Snapshot both lender terms at request creation.** A lender's later publication applies only to future requests. Reading mutable terms at fill or applying a lender-global threshold to open loans would bypass borrower consent and margin-call notice. Lenders still explicitly consent by filling.
3. **Read and verify the hold at both request and fill.** Fill checks borrower-scoped hold identity, escrow, destination, exact collateral amount, and expiry against the new fill timestamp, then saves that expiry for settlement. The oracle and borrowing capacity are also checked again before cash moves. A delayed fill cannot consume the collateral's grace period.
4. **Require an exact hold amount and reserve it exclusively.** Accepting surplus collateral would leave unmatched held bills after repayment/cancellation. A pending request reserves the entire hold; fill consumes it permanently. Cancellation releases it while the token permits release; after expiry it clears the reservation and leaves direct reclaim to the borrower. A cancelled or filled request cannot be replayed, and a consumed hold cannot secure another loan. If a request never succeeds, `releaseUnusedHold(holdId)` lets its owner release the entire recorded hold amount without mandate or price checks. The hold must name this repo as escrow, have positive remaining amount, and be neither reserved nor ever used by a loan. The caller supplies only the ID; the holder is always `msg.sender`. Expired unused holds are reclaimed directly through ATS.
5. **Recheck the current mandate at fill.** Checking only when requesting permits allowlist/cap/rate/approval revocation to be bypassed and lets pending requests collectively exceed the principal cap. Request creation checks its maximum rate; fill checks its actual rate against the current ceiling. Specific approval is evaluated at fill, so a request can be created before its guardian approves it. Missing guardian, disallowed lender, cap, rate and missing approval each have distinct custom errors.
6. **Tightening is per loan, with one pending change and strictly positive notice.** `scheduleMarginCall` accepts only that loan's lender, a strictly lower threshold at or above its fixed positive floor, and an effective time at least `minNoticeSeconds` in the future. A pending call cannot be replaced. Once effective, another call gets a fresh full notice period. This prevents reuse of an old deadline for an unannounced harsher target. Notice is real seconds, independent of the demo day clock.
7. **Apply thresholds by time without a keeper transaction.** `position` and price liquidation use the new threshold at `timestamp >= effectiveAt`. `position` returns the threshold in force and only a still-future pending change. `getLoan` exposes raw stored fields, including a matured scheduled change until the next schedule materializes it; use `position` for current liquidation decisions. The floor can equal the initial threshold to prohibit all tightening.
8. **Require an initial threshold strictly above the borrowing limit.** BillRepo permits equality, which can make a maximum-capacity loan immediately liquidatable. New published terms must satisfy `10_000 - haircut < threshold <= 10_000`. Reject zero notice/grace and a price that becomes zero when normalized, rather than offering illusory time protection or dividing by zero.
9. **Preserve atomic settlement and objective triggers.** All external mutators are guarded against reentrancy. Outstanding principal changes before external calls and rolls back with failures. Liquidation always requires positive total debt. Before maturity it also requires exact debt/value comparison against the effective threshold; term liquidation makes no oracle call. Lowering a threshold changes allowable debt-to-value, not collateral quantity: the cure is partial repayment or full settlement. No collateral-increase mechanism was added.

## Functions in call order for one loan

1. Deploy `OvernightRepo(bill, stablecoinProxy, cash, feed, maxPriceAge, graceSeconds, secondsPerDay, minNoticeSeconds)`. Bill decimals must be zero, cash decimals at most eight, feed decimals at most eighteen. For production day counts use 86,400 seconds; notice and grace are always real seconds.
2. Lender calls `publishTerms(haircutBps, liquidationThresholdBps)` and cash `approve(repo, amount)`. Cash approval amounts must fit a nonnegative `int64` for HTS; use a bounded funding/payment amount. The rate is quoted separately and is fixed only on fill.
3. Borrower calls `appointGuardian(guardian)` once. Guardian calls `setMandate(borrower, principalCap, maxRateBps, approvalAbove)` and `setLenderAllowed(borrower, lender, true)`.
4. Agent reads lender announcements outside this contract, queries `lenderTerms(lender)` and the mandate, and selects a lender. The cheapest lender can be rejected based on an announced future tightening; the contract does not interpret prose or promise that announcement is truthful.
5. Borrower calls bill `createHoldByPartition(PARTITION, Hold)` with the exact collateral amount, escrow equal to this repo, destination equal to the chosen lender, and expiry beyond anticipated fill plus term plus grace.
6. Borrower calls `requestLoan(lender, holdId, collateral, principalUnits, maxRateBps, termDays, thresholdFloorBps)`. Read `getRequest(requestId)`. If necessary the guardian calls `approveRequest(requestId, true)`; `false` revokes it. Alternatively borrower calls `cancelRequest(requestId)` before filling. If request creation reverts, such as after guardian revocation or a cap reduction, borrower calls `releaseUnusedHold(holdId)` before expiry to recover the unreserved bills.
7. Named lender calls `fillRequest(requestId, repoRateBps)`. Read `getLoan(loanId)`, `position(loanId)`, `debtOf(loanId)` and `outstandingPrincipal(borrower)`.
8. Optionally the lender calls `scheduleMarginCall(loanId, lowerThresholdBps, effectiveAt)`. Monitor `position` throughout notice. Borrower cash-approves the repo and calls `topUp(loanId, amountUnits)` to reduce principal or `repay(loanId)` to settle all debt. Repayment releases a live hold without transferring bills; after expiry it settles cash only, and borrower reclaims the hold through ATS.
9. With positive debt, if the effective price threshold is reached, or the term elapses, anyone calls `liquidate(loanId)` before hold expiry. ATS executes the pledged bills only to that loan's lender. There is no separate default debt collection or surplus-collateral sale.

## Untested against the real ATS bond on Hedera

- This new contract has not been deployed or exercised against a real ATS bond, cash token, or feed. Local mocks reproduce only the included hold interfaces; the existing interface's testnet verification does not prove this integration.
- Confirm the actual bond's resolver/facet version, seven-value hold readback, default partition, zero decimals, hold identifier lifecycle, exact expiry boundary, release/execute return values, and whether reading a released or reclaimed hold still succeeds. The mock retains an emptied hold record; cancellation after reclaim depends on that read succeeding, while loan repayment after the saved expiry does not. Also confirm whether any privileged operation can change an active hold's expiry: repayment uses the expiry verified and saved at fill.
- Confirm both lenders and borrower satisfy the real ATS access/control/KYC restrictions, and that this repo can act as escrow without extra roles. Check freeze, pause, protected-partition, scheduled adjustment, maturity/redemption, and privileged hold operations; the mocks do not model them.
- Confirm the configured stablecoin proxy/HTS cash token pairing, decimals, associations, allowances, restrictions and atomic behavior when cash or ATS calls fail. There is no coverage of HTS precompile gas/fee behavior here.
- Confirm real feed normalization, timestamps, freshness, availability and price trust, production day/notice/grace settings, transaction ordering near notice/term/hold expiry, keeper liveness through the grace window, and Hedera runtime compatibility and deployed size.
- The written-announcement lookup, agent reasoning, guardian key provisioning, independent lender processes, and live trap demo are outside this contract package and remain integration work. No end-to-end Hedera or agent-language claim is established by these local tests.
