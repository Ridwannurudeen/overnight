# E0 independent review brief

Read the agreed brief and inspect the frozen ENS-only change against abbbec1.
Work independently and read-only: no edits, tests/builds, private-file reads,
network writes, signing, pushes, deployment or submission. Root runs the actual
fork and cross-app checks, records results and commits locally.

Authenticate the setData ABI and role bits against pinned 07e55a0. Confirm the
exact root grant is checked before registering the child. Initialization bypasses
setter permission checks, so require changed post-creation lender-signed text,
address and nonempty binary writes with authoritative receipt-block resolution.

Check the actual grantSetterRoles(bytes,address) semantics. The second key must
have no root grant, notice text only, and no rate grant. Verify successful notice
publication and exact error/resource/bitmap/caller denials for other profiles,
rate, regrant and sibling resolver. Preserve allRoles escalation and registry
pointer denials. Each lender needs a distinct resolver and reciprocal isolation.

Keep the reviewed diagnostics, canonical receipt poll, one genuine hidden receipt,
300-second deadline, mining sequence and evidence writer unchanged. Correct the
documentation's old claim that lenders cannot delegate any role. The deployed
fork decides whether the pinned data bit actually works; static source agreement
is not that proof. Return findings or a final static PASS with limits.
