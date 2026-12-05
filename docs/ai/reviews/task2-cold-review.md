# Task 2 cold review — initial diff

Reviewer: independent fresh read-only context, gpt-6.2-astra, maximum effort.
Verdict: FIX. No reviewer tests were run; the main agent ran all required gates.
The requested CLI attempt failed before source inspection with
`registered Core launch requires an installed app`; collaboration provided the
fresh read-only review instead.

| Severity | Original source | Finding |
| --- | --- | --- |
| P1 | registration.ts:51 | Node mode 0600 does not establish a private Windows ACL. Establish and verify a protected ACL before writing secrets. |
| P1 | registration.ts:52 | File flush followed by rename does not sync the POSIX directory entry. Ensure durable publication before a broadcast on each supported platform. |
| P2 | registration.ts:143 | An interrupted, signed but unbroadcast reveal can expire before recovery. Recheck prerequisites and simulate before replay rather than spending gas on a guaranteed revert. |
| P2 | registration.ts:174 | A successful receipt alone does not bind a completed checkpoint to its reveal. Verify sender, registrar destination, value and exact calldata or event. |
| P2 | chain.ts:24 | The default viem CCIP reader can follow URLs from a caller-selected custom directory/resolver. Disable off-chain lookup and prove lender isolation with no gateway request. |

The reviewer found the threshold, prefix, field and outer response budgets,
fatal UTF-8 decoding and three-attempt hash check aligned with the plan. The
registration fork test terminates a real registering subprocess after commitment,
then resumes and verifies transaction counts. All five findings were accepted.

## Re-review

APPROVE. All five findings are closed in the reviewed source. Windows private
FileStream creation installs a protected owner-only DACL before contents are
written. Publication flushes the file and uses MoveFileExW with replacement and
write-through flags; POSIX verifies the descriptor permissions before writing,
flushes the file, renames it, then flushes the containing directory.

Unknown pending work is revalidated and simulated before replay. Completed
recovery binds the transaction's sender, registrar destination, value and exact
calldata. CCIP is disabled; the regression uses an inert .invalid gateway and
intercepts any non-loopback fetch before I/O while checking lender isolation.

The final reviewed delta durably republishes a loaded pending intent before
broadcasting its identical bytes. Its regression proves the account nonce did
not advance at interruption and that the checkpoint was replaced before the
fork broadcast. Publication failure aborts before submission.

The reviewer performed no tests, builds, file edits, or private-state reads.
Microsoft semantics checked against:
https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw
