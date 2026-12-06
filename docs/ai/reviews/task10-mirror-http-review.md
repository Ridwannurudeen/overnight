# Task 10 mirror HTTP recovery review

Independent read-only review: approved.

| File | SHA-256 |
| --- | --- |
| audit-wire.ts | 28673a240d73ad37ba3d9833858b2fcbe5e365007afdb8337efe455fa8529358 |
| audit-mirror.test.ts | 6a739d8c139dc7c0613478d7955dbcb85a7a5ab64324faaf5ac09befb8041bf2 |

The helper makes at most four GET attempts against the same URL. Only HTTP429
and500 through599 retry, after400,800 and1600ms. It cancels discarded response
bodies. Optional404 still returns null. Permanent errors, transport failures
and malformed successful JSON propagate. Exhaustion retains numeric HTTP status.

The helper is shared by audit and public account reads. No SDK submission,
transaction identity, acknowledgment or receipt validation is retried or changed.
The original failure proves a non-successful mirror response, with status unknown.

The reviewer inspected both source hashes and the tests without executing them.
Root observed the red regression, then all17 focused audit tests passing.
The complete serial verification result is recorded in the build report.
