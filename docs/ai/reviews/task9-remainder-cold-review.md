# Task 9 remainder cold review

Two independent read-only review contexts inspected the evolving candidate.
The final fresh context approved the exact18 source/test paths against
`b09294e`, independently checking every raw hash and worktree membership.
Neither reviewer edited source, ran tests/builds, accessed actual private
journals/configuration, signed or made paid calls. [Brief](../prompts/task9-remainder-cold-review.md)

**Final static verdict: APPROVE.** Frozen manifest SHA-256:
`afa81cf16d6a2f8d33a0a37d17ec0181fe98c8f935be2b98aa6c677e8a28f791`.

## Findings resolved before the freeze

- Actual linked progress rows failed a strict raw-row parser. The adapter now
  projects and validates phase/hash/status and regenerates explorer links.
  Same-child and shared-parent progress retain prior confirmations while
  rejecting phase or terminal-status conflicts.
- Successful receipt subsets could omit a mandatory mint or substitute another
  transaction. Verification now uses the same command definitions as setup,
  requires the complete inventory, authenticates bytes/sender/value and both
  canonical bounds, and retains strict unconfirmed failure projections.
- Optional association and interrupted gas funding needed historical evidence.
  Association is tied to the role's original funding receipt. Unsigned slots
  are distinguished from actual reverted/successful attempts, and fresh measured
  deficits do not reuse stale amounts.
- Historical completed replay could admit incomplete setup. The stage must
  contain consistent completed account and ETH checkpoints; that branch cannot
  bootstrap missing work. The terminal-before-scenario-done gap is refused.
- Current-head proofs missed parent generation/pointers and a child's changed
  subregistry. Original/current owner, token/resource, resolver and subregistry
  are checked at the shared head, including each child's original zero pointer.
- Saved key/address mismatch or overlapping roles could pay the wrong account
  before post-setup verification. All known role identities and selected signer
  pairs are checked before the first payment, with fresh known Mirror identity.
- An unrelated pending HCS event could coexist with new setup spending. Writable
  admission now checks the global outbox without flushing it. Fully historical
  verification remains read-only and does not drain that unrelated delivery.

The builder reports red-to-green regressions for these boundaries. Final
focused checks passed96 web fixtures and12 ENS fixtures without skips, both
package typechecks, strict lint on ten touched web TypeScript files and diff
check. Root independently owns broad gates and all live proofs; those results
are recorded separately in [the report](../report.md). No source approval or
injected fixture is represented as a real account transfer or registration.
