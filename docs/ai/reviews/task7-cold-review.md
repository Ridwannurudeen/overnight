# Task 7 independent review

Brief: `../prompts/task7-cold-review.md`. A fresh independent read-only review
context inspected the setup, actions, gate journals, relay, operator guards,
regression assertions and installed SDK interfaces. It ran no tests or builds.
Final verdict after corrections: **APPROVE the frozen offline source**.

## Findings and test-first corrections

The original starter saved its final desk too late to resume accepted setup
effects. The gate now preserves generated borrower identity and immutable setup
inputs before a send, checkpoints each signed hash before submission, and
reconciles the exact canonical receipt before repeating a stale simulation.
An uncertain hash quarantines subsequent sends rather than probing with funds.

The reviewer identified these additional concrete paths during implementation:

- Initial gate-borrower funding was ten HBAR, against the plan's five. The gated
  path uses five, then only measured, separately journalled gas deficits. Replay
  does not refill money already spent. Native value, observed signer delta and
  the Mirror parent's charged fee remain separate; refunds are unverified.
- The healthy-loan assertion could liquidate after a delayed resume. It is now
  an exact read-only refusal probe. The later rate-shock liquidation is separate.
- A recorded clock alone did not prevent a new attempt after two funded hours.
  New effects and the prepared-send checkpoint enforce the same deadline;
  accepted-receipt recovery and report-only replay remain available.
- A lagging Mirror fee stayed unavailable forever. Read-only reconciliation now
  enriches missing fees without repeating financial work. Chain completion and
  incomplete spend evidence are distinguished.
- Latest hold state could hide an accepted opening after another caller
  liquidated it. The opening's hold ID and collateral are fixed before approval;
  recovery reads its exact event and historical postcondition. Pledge verification
  uses the receipt block. Missing or duplicate matching events fail closed.
- Raw legacy web setup neither persisted a desk nor held the CLI lease, allowing
  duplicate setup after a restart or concurrent request. The authenticated route
  now returns 409 and directs initialization/resumption to the protected CLI.

The first frozen review retained **FIX** with one P1 and two P2 findings:

| Priority | Reproduction | Correction |
| --- | --- | --- |
| P1 | A crashed gate released its OS lease but retained an unresolved signed hash; web signing could proceed. | The default shared lease validates the protected gate journal under the lock before other state or callbacks. Only gate recovery may reconcile pending hashes. Refusal closes the lease. |
| P2 | Raw balance stayed unchanged while held bills rose; the gate passed although policy still treated raw balance as free. | Retain both pinned measurements and stop before the next loan or a pass. Recheck previously completed pledge samples too. No unverified accounting mode is silently accepted. |
| P2 | ATS simulation returned `[false, 0]`, but its success flag was ignored before signing. | Refuse before caching an ID, execution preflight or submission. |

A further crash regression covered a before measurement without its after
measurement. A non-gate writer now refuses until CLI recovery completes that
observation; malformed journals also fail closed. Tests prove rejection releases
the lease and a later verified handoff can proceed.

Final static re-review verified all these branches and approved. The builder's
serial focused run passed 37/37 (26 gate and 11 guard tests), no skips; types,
all changed-file ESLint and diff checks passed. The main process records its
full final gates separately in `../report.md`.

## Source checks and remaining limits

Installed viem makes legacy transaction chain ID optional. A read-only public
Hashio sample at block `0x29ec608`, observed 2026-12-05 11:05 UTC, returned chain
296 for `eth_getTransactionByHash`; the strict check stays fail-closed. Its
third-party Mirror result also confirmed the hash/timestamp/parent-fee response
shape. This is schema verification, not an Overnight transaction receipt.
The official [Mirror OpenAPI](https://github.com/hiero-ledger/hiero-mirror-node/blob/main/rest/api/v1/openapi.yml)
defines those fields; installed Hiero SDK distinguishes signer execution fees,
native payer fees and transfer effects.

An unknown hash, including a crash immediately before broadcast, still blocks
further sends until a canonical receipt is available. Legacy desks with prior
activity require explicit historical reconciliation. An observed includes-held
balance mode requires updating the dependent free-bill calculation before a
funded continuation. No live ATS behavior, project receipts, actual spend or
refunds have been verified, and no fallback has triggered.

The excluded `docs/ai/run-plan.sh` still has its older below-100-HBAR admission
rule tied to `.desk.json`. The current app workflow uses the protected CLI
directly, not that runner. Node's prescribed environment-file loading is allowed;
the assistant did not manually inspect any actual secret or private-state file.

## Final ENS fixture correction

The main ENS run passed 21 of 22 fork scenarios, but the existing two-second
expiry fixture mined a reverting registration. Its exact revert reason was not
retained before teardown. The pinned registry rejects past expiry, so the
fixture's wall-clock window was removed: registration is explicitly mined at
t+1 with expiry t+2, its receipt block is asserted, then discovery runs after
a block at t+3. This preserves successful registration, actual expiry and the
separate duplicate-beta assertion. The independent reviewer approved this
test-only change; it makes no production ENS change. Final rerun results are
recorded in the main report.

The second ENS run timed out in the isolation case before expiry could run.
Failure-only bounded diagnostics were independently approved: five stage names,
local-only no-retry reads with1.5s timeout, and allowlisted Anvil stderr tokens.
The300s budget and all assertions remain. Main final rerun passed35/35 on
fork12275798,56 local transactions/12,455,408gas; Anvil54344 stopped. Main web
237/237, types/lints and isolated Forge142/one existing skip passed.
