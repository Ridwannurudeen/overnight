# Task 5 cold review

Brief: `../prompts/task5-cold-review.md`. A fresh independent read-only reviewer
inspected the full candidate, the market interfaces and installed Hiero SDK
2.80.0. It ran no tests or builds. The main process owns serial verification.

## Initial verdict: FIX

All seven findings were accepted. Locations describe the initial candidate.

| Priority | Initial location | Reproduction and required correction |
| --- | --- | --- |
| P1 | `run.ts:52`, `audit.ts:196` | An ENS rejection could carry an RPC URL credential into both durable journals before the public filter ran. Classify diagnostics before initial snapshot capture, validate the observation before serialization, and keep provider secrets out of private and public evidence. |
| P1 | `market.ts:508`, `run.ts:278` | A crash before signing a hold recovered as cancelled, but the runner reported the original borrow as completed. Distinguish cancelled, pending, completed and no-action results; preserve the proposal and actual cleanup/revert evidence. |
| P1 | `run.ts:544` | A five-bill immutable hold could pass a fresh four-bill quote while violating a newly required eight-bill reserve. Check the actual remaining reserve; count old collateral only through verified releasable hold evidence. |
| P1 | `market.ts:896`, `run.ts:682` | A liquidated original loan left a retained replacement and a terminal cancelled operation. Successful fill hashes were mistaken for ongoing work, retaining the guardian lock forever. Release terminal failures, retain their immutable result and receipts, and allow the other actor to proceed. |
| P2 | `run.ts:327`, `scenario.ts:64` | Correcting a refused trap notice could replay the old no-send result forever under its stable scenario ID. Preserve old evidence and allocate a fresh durable attempt without repeating completed financial work. |
| P2 | `run.ts:105,571` | Public guardian approval/settlement records used preliminary free-bill verdicts rather than the validated decision that included the request's verified hold. Project the actual signing verdict, while labeling actual free and already-held bills separately. |
| P2 | `audit-wire.ts:62,107` | Twenty-five valid 257-part records need 6,425 rows, exceeding the reader's 6,400-row budget. Align the finite read budget with the supported record/part limits and explicit duplicate policy. |

The reviewer independently verified that the native SDK path binds its ID,
disables regeneration, submits one SDK chunk and uses `getReceiptQuery` directly.
It avoids the SDK convenience receipt path that can re-execute a transaction.

## Test-first corrections

Six initial regressions reproduced the first recovery, privacy, reserve and
retry defects. Further regressions covered terminal guardian recovery, the
public signing verdict and actual free/held semantics, strict observation
capture, and pagination above 6,400 physical messages. Real-adapter tests use
an injected offline ledger, including a pre-signature interruption, reverted
fill and liquidated original loan. At handoff, 87 affected audit, market,
offer and scenario tests passed together; TypeScript and explicit service
ESLint passed. Both-price guardian refinancing remains covered.

## Re-review refinements

The reviewer retained two concrete branches of operation ownership and retry:
an older in-flight operation's cleanup or guardian request could be presented
as a new requested borrow, and an error before the market created an operation
could strand the scenario even after the RPC recovered. New real-adapter
regressions reproduced both before their fixes.

The market now checkpoints the older recovery identity through the runner before
cleanup. A restart can recover its original evidence even after that live flow
has cleared; the new monetary ID remains unseen and cannot inherit the older
request. A crash regression caught the missing pre-cleanup checkpoint before
this correction. Verified no-send errors can acquire a fresh scenario attempt
only while the original ID is still unseen. The final affected market/scenario
run passed 74/74; types and explicit service ESLint passed. Main web validation
then passed 182/182 with no skips.

The final re-review traced that same ownership requirement through new wait and
refusal ticks, which can still clean up an older request. Both action variants
now use the durable source checkpoint and replay path; direct unlabelled waits
retain their existing owner-operation recovery behavior. Two real-adapter
regressions failed before the fix, including process loss after cancellation
but before the runner saved its outcome. They verify the exact HCS cleanup
receipt/source, no new borrow, no repeated cleanup, and a terminal guardian memo
when cancellation is proven. The affected suite passed 76/76 with clean types
and explicit service lint.

Named recovery of a still-live guardian request also needs full persisted
evidence, rather than the delta used by an ordinary passive wait. Four more
real-adapter regressions covered guardian approval and lender allowance, each
with a success and revert, across process loss before the runner saved its
outcome. Named recovery now replays the source's confirmed evidence even while
that request remains pending; direct unlabelled waits still report a new receipt
once. All 51 market tests passed after the fix.

## Final verdict: APPROVE

The reviewer verified all four final crash cases, their exact HCS hash/status
attribution, and unchanged chain-command counts. All accepted findings and
re-review refinements are resolved. It ran no tests or builds.

Main final verification: web types, Next lint and explicit service ESLint passed;
188/188 web tests passed without skips. ENS types and 31/31 tests passed on fork
block 12275029 (53 local transactions, 12,297,971 gas; Anvil 36484 stopped by
teardown). Isolated Forge build/tests passed: 142 passed, no failures, one
existing Hedera-only skip. The final web refinements changed neither ENS nor
Solidity source. Diff checks passed. Real-network behavior remains owner-gated.
