# Task 6c.2 ENS timeout investigation

Fresh read-only solver: diagnose the full fork gate's300s parent timeout.
Interrupted registration passed in81.56s; stale-unbroadcast-reveal was canceled
after116.36s without an assertion mismatch. Later tests could not start because
their parent finished. Compare prior Task7 runs and actual installed source.

Read fork.test.ts, registration.ts, chain.ts, private-file.ts and viem2.58.10.
Do not inspect actual private configuration/checkpoints, edit files, run tests,
builds or model calls, sign, push, deploy or submit. Do not display payloads,
keys, raw provider errors or credential-bearing URLs. Return a source-supported
cause, or the smallest bounded observability plan before another run. Do not
increase the deadline, skip assertions or bypass durable private-file handling.

Investigate operation/receipt waits, withheld reveal and expired commitment,
nonce state, block-time reads and synchronous Windows checkpoint work without
assuming any one caused the delay. A separate existing builder implements an
accepted test-only plan; root runs the actual gate.

Review the frozen diagnostic diff for failure-only output, bounded fixed labels
and counts, snapshots before no-retry1.5s loopback probes, no sensitive data,
pass-through return/error/mock semantics, installed Node HTTP event shapes and
restoration. Preserve all original assertions,300s, Anvil settings, transactions
and mining. A passing rerun does not prove the earlier stall's cause.
