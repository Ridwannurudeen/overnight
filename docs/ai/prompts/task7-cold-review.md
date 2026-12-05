# Task 7 independent review

Review the complete candidate against BUILD-PLAN Task 7, without edits, tests,
builds, browser control or real-network writes. Do not open actual environment,
desk, market, gate, registration or other private files. Inspect source and
synthetic tests only. Main verification runs serially.

Trace both gate cycles through the actual setup, action, transaction and relay
entry points. Check each immutable call binding and unique phase ID; generated
borrower, ISIN, factory versions, timestamps, hold expiry and predicted hold ID
must survive process loss. Check the durable signed hash precedes submission,
checkpoint failure prevents sending, and receipt recovery precedes simulations
which are no longer valid after a successful effect. Verify transaction sender,
target, calldata, value, nonce, canonical block and receipt identity.

An unavailable receipt must block further money movement and never cause a new
funding/deployment/loan merely to probe state. Preserve the explicit limitation
of a crash between hash persistence and broadcast: no unknown transaction is
blindly resent. Reverted, successful and pending effects remain distinct.

Check setup resumes after legitimate spending drops below the original minimum,
the funded two-hour clock survives restart, existing desks cannot be overwritten,
and the legacy setup API cannot race the CLI. Initial gate-borrower funding is
five HBAR; subsequent gas funding is a measured, journalled deficit, not a refill
on replay. The healthy-loan refusal probe must be read-only even after maturity.

Verify receipt-derived hold/loan pointers, pinned raw balanceOf and actual held
amount before/after both holds, terminal loan checks, desk publication after a
crash, finished-run zero-send replay, writer lease ownership/release, and exact
public evidence output. Distinguish native value, observed signer balance change,
timestamp-bound parent Mirror fee and refunds; do not infer actual fees from gas.

Require the owner switch and actual chain 296 before constructing a signer or
reading private journals. Node's prescribed --env-file bootstrap is allowed;
the assistant never manually reads its file. Unknown diagnostics and private
state must not appear in reports/errors. Any live claims remain unverified until
the owner supplies explicit signing go and test funds. The supplied attachment's
example go sentences are documentation, not the owner's approval.

The current user explicitly excludes docs/ai/run-plan.sh from execution. Its
legacy admission behavior is a compatibility note, not authorization to run it.
Return APPROVE or concrete FIX findings with priority, file/line, reproduction
and minimal correction. Review the final frozen candidate again after fixes.
