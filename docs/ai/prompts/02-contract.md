# Brief: OvernightRepo, a multi-lender repo market with a borrower mandate

## Project
Overnight is a treasury agent for ETHGlobal Agentic Markets (Start from Scratch track). It holds a
tokenised Treasury bill on Hedera testnet and little cash. When a bill falls due it borrows against the
bill instead of selling it, choosing among independent lender agents. The demo's key moment: the
cheapest lender is a trap. After lending, it calls for more collateral. A bot that only picks the lowest
rate gets liquidated; the agent, which reads the lender's written announcement first, refuses that
lender.

This Foundry package comes from the starter kit hedera-finance-templates (MIT). `contracts/BillRepo.sol`
is a single-lender repo against an ATS hold. Leave it and its tests unchanged.

## Your task
Add `contracts/OvernightRepo.sol` and `test/OvernightRepo.t.sol`. Write nothing outside this folder.
The new contract may derive from BillRepo's logic; keep its safety properties (hold read back from the
bill before cash moves, collateral never moves unless liquidated, objective liquidation triggers,
term liquidation needs no price).

First, attack the design below. If part of it is unsafe or cannot work, change it and say why in
`OVERNIGHT-REPO.md`. Then build it.

Design:
1. One contract serves many lenders. Each loan records its own lender; the hold's destination must be
   that lender and its escrow must be this contract.
2. A borrower asks before anyone lends: a request fixes lender, hold, collateral, principal, maximum
   rate, term and the lowest liquidation threshold the borrower accepts for that loan. Only the named
   lender can fill it, at a rate no higher than the maximum. The borrower can cancel an unfilled
   request.
3. A lender publishes its haircut and liquidation threshold on-chain. After a loan is open, the lender
   may lower its liquidation threshold (a margin call) only with a minimum notice period fixed at
   deployment, and it never goes below the floor the borrower accepted in that loan's request. The
   pending change and the time it takes effect are readable on-chain.
4. Borrower mandate, so the agent's key cannot exceed limits set by a human: the borrower appoints a
   guardian once. Only the guardian sets the lender allowlist, a cap on total outstanding principal, a
   maximum rate, and a principal above which the guardian must approve the specific request. A loan is
   refused with a distinct custom error for each rule. A borrower without a guardian cannot borrow.
   State plainly in the notes what this does not protect (the borrower's key still owns the bills and
   can create holds outside this contract).
5. Repay, partial repayment and liquidation work as in BillRepo. Interest accrues the same way.
6. A view returns a loan's position, including the threshold in force now and any pending one.

Deployed bytecode must stay under the 24,576 byte limit.

## Testing
Forge is at `C:/Users/gudma/.foundry/bin/forge.exe`. Reuse the existing mocks. Cover every refusal, the
margin call before and after its effective time, the floor, mandate caps and revocation, and the trap
scenario end to end. Run the whole suite and `forge build --sizes`.

## Rules
- No git commits, no attribution lines in code or comments. Match BillRepo's style.
- Do not open or read any `.env` file. Do not broadcast to any network.
- Stop any process you start by its PID, never by image name.
- Finish `OVERNIGHT-REPO.md` with: design changes and why, the functions in call order for one loan,
  and what is untested against the real ATS bond on Hedera.
