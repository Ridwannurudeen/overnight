# Brief: cold review of the ENS lender directory

You did not write this code. Edit nothing, sign nothing and send no transaction. Do not open any
`.env` file other than `.env.example`.

Review `packages/ens` (commit `e883e53`) against `docs/ai/prompts/01-ens-leg.md` and the binding
design in sections 3 and 4 of `docs/GOAL-codex-overnight.md`. Lenders are independent and may be
hostile: each controls every record in its own resolver.

Check in particular:
- Can one lender make `discoverLenders` throw, hang, return another lender's data, or hide an honest
  lender (record size, encoding, malformed addresses, reverting or gas-heavy resolution)?
- Can a lender's records pass verification while pointing somewhere other than they claim, or can a
  lender gain any right beyond editing its own text and address records?
- Is untrusted text (notice, agent context, endpoints, repayment preference) bounded before a caller
  hands it to a model or a page?
- Discovery: missed, stale or duplicated entries, reads from different blocks, and provider log limits
  against the public Sepolia RPC as the block range grows.
- CLI writes: wrong chain, wrong key, or a partial run that cannot be resumed.
- Tests that cannot fail, and claims in `NOTES.md` that the code or tests do not support.

Report only defects you can support, each with file:line, a concrete scenario and a fix, ranked. End
with exactly one line: `VERDICT: CLEAN` or `VERDICT: FIX`.
