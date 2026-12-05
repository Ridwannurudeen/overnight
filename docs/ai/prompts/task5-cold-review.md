# Independent Task 5 review

Review the full uncommitted Task 5 candidate against the complete Task 5 plan and
the decision/audit requirements in the goal. Read actual source, tests, Task 4
interfaces, and the installed Hiero SDK implementation. Do not modify files or
run tests/builds; the main process owns serial verification. Never inspect real
environment, desk, state, journal or key files. No signing or network writes.

Trace receipt loss and process death at every native and financial boundary.
The HCS guarantee is at least one confirmed physical copy for each immutable
logical event part before a financial action, with matching duplicates deduped.
An expired unconfirmed native attempt can acquire a new native ID under the same
logical ID and exact wire bytes after reconciliation; this never repeats an EVM
action. Check valid-start/duration handling, installed SDK receipt convenience
methods and automatic regeneration/retry, Mirror lookup identity/type/nonce,
durable native attempts before sends, canonical topic pinning and late duplicate
topic creation. Distinguish transport ambiguity from confirmed failure.

Verify the full evidence digest includes exact notices, rejected discoveries,
policy input and decision, immutable approval/fill evidence and actual outcomes.
It must not serialize private Context/Store/keys. Confirm atomic private durable
publication, all messages at most 1024 UTF-8 bytes, lossless multipart reassembly,
full digest validation, matching duplicate handling, conflicting-replica refusal,
bounded safe Mirror pagination, and 25 complete logical records even when a
record crosses pages. Do not accept dropped verdicts or truncated Unicode.

For tick, trace the outer single-process queue, outbox flush, persisted intent,
decision acknowledgment, full-action and budget revalidation, operation status,
first dispatch, reconciliation and outcome acknowledgment. Same lender/type with
a changed amount, term, collateral, economics or old debt must not initiate the
old action. Distinguish an unseen operation from an active or terminal operation.
A filling/settling observation error must still permit authorized recovery of a
saved intent after audit flush. A public read must never perform that recovery.
Return success, confirmed revert and still-unknown hashes with their real status.
Check pending guardian waits do not hide newly reconciled receipt evidence.

Trace guardian approval and lender fill independently. Preserve the actual
pre-signing callback evidence across crashes where an already-confirmed hash
bypasses callbacks on retry. A guardian audit acknowledgment precedes fill.
Fresh pre-fill policy adds back only the request's verified live hold, preserves
unpaid obligations and buffer, and accounts for current old debt. An already
filled replacement may settle without a new-credit callback. Retry transport
with immutable bytes; a genuinely new refused/successful attempt needs its own
immutable event identity.

Inspect scenario state schema and restart behavior: stable run anchors, two actor
plans, receipt-backed paid/inflow claims, stable payable and inflow IDs. A payable
intent is not payment. Verify fake-market arithmetic against the contract, both
prices, original bot liquidation, agent safety, guardian wait/refinance, interest
advancing before fill, genuine-inflow early repayment, and HCS outage gating.

Public audit/topic/plan readers must use fixed testnet URLs, validated identifiers,
fresh persisted data and no signers, client creation, model calls or writes.
Unconfigured readers return honest empty state. Check shared queues and file
identity under the documented one-process/writer assumption. Report concrete
reproductions, severity and source locations; return APPROVE or FIX.
