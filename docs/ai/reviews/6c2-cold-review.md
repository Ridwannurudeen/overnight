# Task 6c.2 independent review

Brief: [6c2-cold-review](../prompts/6c2-cold-review.md). A fresh independent
read-only context reviewed the frozen diff against9be25a1, the agreed brief,
actual contract constraints, signing calls, journal boundaries, HCS evidence,
public comparison and regression assertions.

**Final verdict: APPROVE. All reported findings resolved.**

## Findings and test-first corrections

| Finding | Correction |
| --- | --- |
| Pre-floor v1 saved decision inputs/actions cannot be safely regenerated with the new fields and policy. A narrow7500 opening default did not fix this. | New decision journals arev2. Existing incompatible journals/openings refuse before new audit/market writes, preserving their bytes and naming9be25a1 for prior-code reconciliation. No legacy proof or floor is invented. No funded pre-upgrade Overnight run is known. |
| A completed guardian refinance with a liquidated original could lose its accepted lender reason/rate on replay because receipt lookup inferred the wrong operation owner. | Replay explicitly uses the original operation owner and retains its admission and settlement evidence. |
| Immediate acceptance existed only in memory while the lender allowance was signed/awaited. A failed or interrupted allowance could erase it from later cancellation evidence. | Persist the immediate decision before that side effect. Guardian acceptance remains atomic with phase=filling after its independent fresh borrower validation. |
| Reverted guardian fill, confirmed cancellation, then loss of the coordinator save could leave a cleared opening but incomplete approval memo. Replay lost accepted/cancel/reverted evidence. | Check terminal operation status before requiring an active opening. Return full operation-owned evidence and classify cancellation independently of whether the lender accepted. |
| The fake adapter accepted floor0, unlike the contract, and replayed an old pending ID after guardian refusal. | Match request bounds and return final cancellation/admission evidence on replay. |
| The calm twin changed an assessment directly while retaining trap prose. | Exercise the exact agreed calm bulletin through the public preview and assert unchanged terms/holdings plus all three strategy choices. |

The reviewer rechecked the frozen corrections. The own-name signer identity,
advertised-rate fill and durable refusal/cancellation paths satisfy the brief.
The double-interruption regression uses the actual coordinator and a mock
ledger, asserting successful/reverted receipt statuses, accepted440 terms and
no repeated sends. Existing market race assertions remain. The floor-rule
comparison has no executable actor or signing route.

This was a static read-only review, not a gate run or security audit. The
builder reported204 affected web tests and10 ENS record tests green, plus
types/lints. Root's independent full gates and browser results are recorded
in [the report](../report.md). No live extraction or settlement is established.

## ENS timeout investigation and diagnostic review

Solver brief: [6c2-ens-timeout](../prompts/6c2-ens-timeout.md).

Root's first full ENS run reached the unchanged300s parent deadline during the
stale-unbroadcast-reveal case. The preceding interruption case passed in81.56s,
versus27.00–27.35s in the earlier Task7 runs. The stale case was still running
at116.36s, versus29.93–33.47s previously. No registration assertion mismatch
preceded the cancellation; later parent-finished failures were fallout. No
specific RPC, checkpoint operation or production defect was proved.

A fresh independent read-only solver inspected the actual registration flow,
installed viem and private-file helper. It recommended a test-only diagnostic
change and approved the final frozen diff after corrections. The report now
captures fixed stages, bounded recent/slowest operations, exact-loopback RPC
timings through native Node HTTP completion, and synchronous private-helper
timings. It snapshots before at most five1.5s/no-retry loopback reads. Only
numeric/fixed status metadata is emitted on failure; hashes remain in memory.

Review removed raw-hash output and froze stderr signals before probes. Installed
viem already canonicalizes the loopback origin; accepting both URL spellings is
defensive coverage, not proof that the original tracing matcher was broken.
The solver verified native Undici event payloads against Node24.22.3 and mock
descriptor restoration against the runtime. All subscriptions, fetch and Windows
spawn instrumentation are restored. The actual private-file helper, assertions,
300s deadline, sends, mining sequence and Anvil flags remain unchanged.

The solver ran no tests and made no edits. Its verdict is static approval of
the diagnostic candidate. Root's instrumented gate result is recorded separately
in the report; a later pass does not retrospectively explain the earlier stall.

The instrumented run reached the deadline in isolation/receipt after149.25s of
head-only waiting. The bounded probe found the exact transaction and its reverted
receipt already mined in the same canonical head, with no pending nonce gap.
Private-file timings and active RPCs did not account for that wait. Installed
viem2.58.10 rereads receipts on emitted block heights; its watcher suppresses
unchanged heights. The trace proves that waiting pattern, not the exact initial
receipt-miss timing or cause.

The independently approved fix changes only the isolation fixture to poll the
original hash every250ms, retrying only TransactionReceiptNotFoundError. Scoped
requests and delays honor the original parent cancellation signal. The fixture
hides exactly one genuine matching receipt as null, then requires the next
genuine receipt to match the submitted hash, report reverted, and match the
canonical block. Lender B's unchanged-record assertion still follows. It adds
no transaction or mining step and changes no production registration/library
code. Root owns the final full gate; the earlier stale-case slowdown remains
unattributed.

Root's actual and labelled-synthetic browser checks passed at1440/375/320:
three comparison cells, no page errors, scrollWidth equal to clientWidth.
The independent visual review approved all three widths and confirmed retained
positions, log, preview, operator controls and synthetic disclosure. No section
or motion was removed. The local QA server and browser were closed afterward.
