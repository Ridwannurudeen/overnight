# Task 10 fee quote review brief

Review the seven-file fee repair against `3d39663`, read-only. Do not edit,
sign, access private files or start another builder.

The original failed run and two closure attempts retained their public receipts.
A read-only account stub stopped before signing and showed a higher second gas
estimate than the exact balance funded by the first estimate. Check that one
per-attempt gas limit and gas price reaches funding, fresh simulation and the
actual signed transaction. Nested operator top-ups need their own quote.
Keep the 125 percent margin, confirmed balance guard, fresh simulation refusal,
pending nonce lookup under the transaction lock, ownership/time checks and
original signed-hash reconciliation.

Review the tests for isolation as well as assertions. The signed-call fixture
must select in-memory persistence before either signing checkpoint. The wallet
client's separate chain-ID request must be handled locally; reject other fetch
calls. Verify changed gas and price cannot outgrow the funded quote and that a
fresh refusal still signs and sends nothing.

The earlier fixture damaged the local market journal. Live operations remain
suspended pending owner restoration and independent verification. Source
approval is separate from that recovery gate. Report concrete blockers first,
or approve the exact source hashes for commit after root runs the gates.
