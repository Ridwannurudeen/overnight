# Brief: cold security review of OvernightRepo

You did not write this code. Edit nothing and broadcast nothing. Do not open any `.env` file; Forge
loads `.env` from its working folder, so do not run it from `packages/foundry`.

Review `packages/foundry/contracts/OvernightRepo.sol` and its tests against
`docs/ai/prompts/02-contract.md`, comparing with the starter kit's `contracts/BillRepo.sol`.

Look for ways that:
- a lender can take collateral it should not, change terms the borrower agreed to, or use a margin
  call to liquidate without the promised notice or below the borrower's floor;
- a borrower or agent key can exceed the guardian's mandate, reuse a hold, or get the bills back while
  still owing;
- a request, hold or loan can get stuck, or the outstanding principal total can drift;
- behaviour differs on Hedera: ATS holds, HTS token transfers and allowances, timestamps;
- a test cannot fail, or an important case is missing.

Report only defects you can support, each with file:line, a concrete scenario and a fix, ranked. End
with exactly one line: `VERDICT: CLEAN` or `VERDICT: FIX`.
