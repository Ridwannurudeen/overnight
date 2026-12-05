# Task 3 cold review

Fresh independent read-only reviewer; brief in
`../prompts/task3-cold-review.md`. Initial verdict: FIX.

| Severity | Finding | Test-first correction |
| --- | --- | --- |
| P1 | Overlapping handles could overwrite the other handle's cache file and reinterpret the same relative notice at a different time. | Shared per-file cache and pending-assessment state across handles in the one Node process. Regression initially observed 2180 instead of 1180; a fresh child process also proves both notices survive on disk. |
| P1 | The production reader for lender terms and token liquidity at one block was absent. | `createChainOfferReader` reads one uncached block number and binds both viem contract reads to it. A synthetic RPC transport checks the actual block arguments and decoded terms. |
| P2 | A synchronous throw from the chain provider bypassed its promise catch and stopped the lender list. | Invocation and await now share the external-boundary catch. Regression proves the next lender remains available. |

All three regressions failed before their fixes and passed afterward. Final
re-review and final gate counts are recorded in the build report.

Final independent re-review: APPROVE. The reviewer verified shared completed and
in-flight state, the real fresh-process persistence regression, the production
getter's field order and block arguments, and both synchronous/asynchronous
failure isolation. No reviewer tests or builds were run.

The cache assumes the plan's one long-lived Node process and one cache writer.
CLI and web integration must preserve that boundary; independent processes may
not concurrently write this cache file.
