# Task 4 cold review

Brief: `../prompts/task4-cold-review.md`. A fresh independent read-only review
context inspected the candidate and installed viem source. It ran no tests,
builds or live applications. The main process owns the gates. The CLI review
backend limitation is recorded in the Task 2 report.

## Initial verdict: FIX

Six P1 and three P2 findings were accepted. Locations refer to the initial
candidate; the final implementation has moved them.

| Severity | Initial location | Failure and correction |
| --- | --- | --- |
| P1 | `repo/rpc.ts:94`, `overnight/ledger.ts:199` | viem can return a replacement receipt while the journal labels the submitted hash successful. Derive the hash from signed bytes, disable replacement detection, and require matching submission and actual receipt hashes. |
| P1 | `market.ts:629,641,404` | Supplied offers retained older lender terms and liquidity. Refresh them at the observation block and bind the immutable request haircut and threshold to the verified quote before approval or fill. |
| P1 | `market.ts:475` | A guardian request whose hold no longer spans term plus grace remained pending forever. Cancel an unfillable request and reclaim an expired hold. |
| P1 | `market.ts:681,706` | Recovery could initiate an unsigned standalone transfer after a fresh wait/refusal. Reconcile signed final transfers; cancel unsigned stale transfers. Preserve settlement after a replacement has filled. |
| P1 | `market.ts:700,781` | Repeated top-ups and unkeyed payable retries could spend twice. Require stable IDs bound to actor and complete action; expose operation status and retain terminal evidence. Payables require their stable identity. |
| P1 | `store.ts:93,155` | Windows case aliases opened independent stores and queues for one file. Use native realpaths and the actual directory case mode, including before creation; preserve distinct files in case-sensitive directories. |
| P2 | `market.ts:312`, `ledger.ts:228` | A historical allowance could be consumed between a policy veto and retry. Re-read and establish the exact bounded allowance before the final callback. |
| P2 | `market.ts:632` | A concurrent borrow changed the local loan ID after an observation captured an older head. Capture the actor's loan reference before the first await. |
| P2 | `market.ts:429`, `ledger.ts:195` | Cleanup omitted the hash of a recovered reverted fill. Return confirmed failed transaction IDs separately from successful transaction IDs. |

The reviewer also verified all 87 ABI entries against the compiled artifact.

## Test-first fixes

The added Windows regression run produced 12 failing assertions across 36 tests
before the fixes (24 passed). It reproduced duplicate top-ups, stale transfers,
expired guardian collateral, consumed allowances, stale terms/liquidity, the
observation race, missing reverted-fill evidence and aliased store handles.
Additional regressions covered native case-sensitive directories and replay of
a guardian request after a lost response. The combined focused suite then
passed 107/107 with no skips; focused TypeScript, ESLint and diff checks passed.

## Re-review refinements

The first re-review retained two P2 cases: a changed journal ID while acquiring
a post-fill head, and newly reconciled guardian/allowance receipts disappearing
on the pending-request return. Four regressions failed before the fixes,
including continued concurrent changes and loading an opening without its
immutable economic terms. Observations now retry once and fail closed on a
second change; passive recovery returns newly confirmed evidence only. Both
opening terms are required, rather than supporting hypothetical old journals.
The main web suite then passed 134/134. The reviewer approved those fixes.

The main agent then traced a distinct interval: a fill is already mined but
receipt reconciliation has not yet published the new local loan ID. The reviewer
confirmed this additional P2. Three regressions failed before the fix. Public
observation now raises `MarketObservationPendingError` during `filling` or
`settling`, checking around head acquisition; guardian callbacks can still
observe `opening` and `approval`. Recovery through an authorized wait remains
available. Market/store tests passed 46/46 after this fix.

## Final verdict: APPROVE

The independent reviewer verified the final source and all three transient-read
regressions, without running tests or builds. All accepted findings are resolved.
Main verification: web types, Next lint and explicit service ESLint passed;
137/137 web tests passed with no skips. ENS types and 31/31 tests passed on fork
block 12274759 (53 local transactions, 12,297,899 gas; Anvil 33756 stopped by
teardown). Isolated Forge build and tests passed: 142 tests, zero failures, one
existing Hedera-only skip. ENS and contract source did not change during the
final web-only refinements. Diff checks passed. Real Hedera behavior remains
unverified and owner-gated.
