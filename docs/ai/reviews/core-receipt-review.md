# Core financial replay review

Independent read-only core review at879ec1c found one financial replay blocker
and one recovery limit. This review precedes later merges and final claims.

The ledger could replace a saved success with reverted when a later RPC
receipt contradicted it. A subsequent payable recovery could send again.
Root reproduced two transfers where one was required, using the real market
payment path and an explicit temporary durable store.

The fix rejects a final-status contradiction before writing. Only a signed
checkpoint may advance to a final status. Its pending hash keeps the operation
blocked for reconciliation. Root's regression passed after the fix, covering
two fresh reloads, preservation of the successful receipt and completion from
a consistent receipt with no second send. The reviewer approved these hashes:

| File | SHA-256 |
| --- | --- |
| ledger.ts | 759f1899fe4444d784f0a28af529aa489080a80526723382f96b6350e85190af |
| ledger.test.ts | b284511021f33fd4f566cff3303d17114423d0f18535e58f50d58b2b5f04fde0 |

The separate HCS limit is an ID saved before submission, then expired without
an observed receipt. A replacement may succeed while strict readback still
blocks the original unresolved ID. Preserve the uncertainty and operational
hold described in the hosting runbook. No current run was observed hitting
that case. A404 is not an authenticated success or failure.

Coverage included contract authority and settlement, market signing and
payment recovery, HTTP signing guards, writer leases, private-file handling,
ENS notice replay, trap reset and terminal checks, and the mirror retry patch.
The reviewer ran no tests or live operations and read no private state. Root's
full verification is recorded in the build report before the final commit.
