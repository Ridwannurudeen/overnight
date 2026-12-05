# Brief: re-review the OvernightRepo fixes

You did not write this code. Edit nothing and broadcast nothing. Do not open any `.env` file and do not
run Forge from `packages/foundry`, because it loads `.env` from its working folder.

Review commit `fd4b62c` (`git show fd4b62c`) against `docs/ai/prompts/04-contract-fixes.md` and the
whole of `packages/foundry/contracts/OvernightRepo.sol`.

Check in particular:
- `releaseUnusedHold`: can it release bills that still secure a pending request or an open loan,
  including through a cancelled, replaced or repeated request, or another borrower's hold id?
- Repayment around hold expiry: the exact expiry boundary against the starter kit's ATS interface and
  mocks, a hold already reclaimed, and whether `outstandingPrincipal` can drift.
- Zero debt: any path that still liquidates, or that leaves a loan or hold stuck.
- Whether each of the new tests would fail without its fix.

Report only defects you can support, each with file:line, a concrete scenario and a fix, ranked. End
with exactly one line: `VERDICT: CLEAN` or `VERDICT: FIX`.
