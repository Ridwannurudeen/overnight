# Task 10 mirror HTTP recovery review

Review only the bounded read retry in audit-wire.ts and audit-mirror.test.ts.
Do not run a live command, build, test, send or edit. Confirm the frozen hashes,
maximum attempts, retried status codes, failed-body cleanup and preservation
of existing missing, malformed and permanent-error behavior.

The same reserved trap UUID stopped before its evidence callback. Sanitized
frames identify mirrorJson's non-successful HTTP response while verifying an
existing native HCS receipt. The original numeric status was not retained.
Do not claim that the historical response was specifically 429 or 503.

Only HTTP GET reads may retry. Native transaction IDs, signed transactions,
SDK submissions, receipt matching and acknowledgment validation stay unchanged.
No offers.ts, records.ts, trap, secret or journal edit is part of this patch.

Root reproduced two failing tests before the fix. The focused new and existing
audit suite then passed all 17 tests with zero failures or skips. Full serial
web verification follows before the commit and paid resume.
