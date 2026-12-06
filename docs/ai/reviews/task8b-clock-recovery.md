# Task 8b clock recovery cold review

A fresh independent read-only context reviewed the
[brief](../prompts/task8b-clock-recovery.md) against `3a4623f`. It edited no
source, ran no tests or paid calls, and inspected no actual private journals or
configuration. It independently matched all eleven changed paths and their
raw file hashes to manifest SHA-256
`5312c64a5b3a1d26e567bafc640d039dcdd97dba4238ddfe75cb1f368d86c023`.

**Final static verdict: APPROVE.** No blocking source findings remain for the
supported guarded CLI and canonical lease.

Two blocking findings were reproduced and corrected:

1. Passing the new optional-argument audit drain directly to a promise queue
   allowed the preceding result or error to become its event filter. A queued
   flush could falsely resolve without delivering pending evidence. A
   zero-argument closure restores global draining. The overlapping failed-write
   regression failed before the fix and passes without duplicate messages.
2. The missing-intent financial-history fence originally ran only when an
   archive existed. An unknown successful checkpoint could pass without one.
   The fence now runs unconditionally before any successor scenario, HCS event
   or financial effect. Its no-archive regression failed before the fix.

The reviewer inspected original-horizon proposal scheduling, strict fresh
revalidation, the bounded immediate retry, canonical closure, per-event HCS
acknowledgements, persistence ordering, UUID recovery and archived replay.
Root separately caught and corrected a test-only TypeScript narrowing error.
Root owns full-suite verification and the funded closure, successor borrowing
and repayment evidence. Static approval does not establish those live results.

## Owner-requested WSL launcher

The reviewer separately approved the added twelfth source/test path,
`packages/ens/test/fork.test.ts`, raw SHA-256
`9c68c8897f7d0b00fdeb763982a8219844178cbca1fb6d27c93d793ece3dc14a`.
The original eleven files retain every approved hash. The launcher selects the
exact owner-specified WSL command only for Windows with `ANVIL_WSL=1`. All fork
arguments, the default launch path, hidden window, deadline and assertions stay
unchanged. Teardown kills and awaits its Windows child. Root must independently
compare guest Anvil processes against the empty pre-run baseline before claiming
cleanup; a Windows launcher exit alone does not establish guest termination.

The combined twelve-file manifest has SHA-256
`8ef09abc861952010f68a6e06919941fbbb0006f7f3c6e1164328af05e2abe2f`.
