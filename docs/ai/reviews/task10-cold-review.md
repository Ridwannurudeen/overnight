# Task 10 cold review

An independent read-only reviewer inspected the implementation and its recovery
boundaries, then recomputed every raw hash in the final 15-file source manifest.
The reviewer did not edit source, run tests or builds, inspect actual private
configuration or journals, access networks, or sign. [Brief](../prompts/task10-cold-review.md)

**Final static verdict: APPROVE**, conditional on root's final test/build gates.
[Manifest](task10-source-freeze.json) SHA-256:
`04d114acd58e218c8d61e09e7bbe9f88e0532aa20afa3d93db69762f9defe271`.

The reviewed fixes include independent preparation/closure reset intents,
authenticated loan ownership and exact fill checkpoints, attributable model
responses, original-block ENS notice proofs, both quote windows, canonical
margin/cure/liquidation/terminal evidence, complete physical HCS readback,
historical replay, immutable deadline closure and journal crash recovery.

Regression findings resolved before approval included a harmless opening retry
being counted as another successful loan, post-liquidation interest disappearing
from the surplus calculation, an empty CLI selector falling back to execution,
a saved timely terminal being incorrectly eligible for failed closure, and
closure acknowledgement loss blocking its own original delivery recovery.

The final signer review found that an operator gas transfer inherited the
participant's later guard. Funding now snapshots its own exact-balance guard
in a separate ledger; the participant retains fresh deadline and ownership
checks after funding and at signing. The regression exercises actual signing
with generated test keys and mocked RPC, a 96-unit deficit, one operator relay,
one participant checkpoint and replay without a second top-up.

No source blockers remained in the approved snapshot. This is source approval,
not evidence that the trap has executed on public testnets. Root's final gates,
commits and actual transaction links are recorded separately in [the report](../report.md).
