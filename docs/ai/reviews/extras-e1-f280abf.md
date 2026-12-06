# Preliminary E1 review at f280abf

This reviews the first ENS-only commit on Claude's extras branch, not its eventual
finished integration. Hold merge and live consent publication until the findings
are addressed and the final branch is independently reviewed and tested. Root has
not changed offers.ts or ENS records.ts.

1. consent.ts needs an actual RPC chain-ID check for296 and a well-formed code
   result at a pinned Hedera block. Viem2.58.10 maps the genuine `0x` result to
   undefined, while a malformed null result can also reach the falsy branch.
   Preserve that distinction. Pin code and ERC1271 reads to one block.
2. consent-chain.ts currently calls the unjournalled send helper. Bind the child,
   expected resolver, signer, account and calldata before relay; save the signed
   transaction, reconcile its original hash on retry, then verify both records
   at the canonical receipt block. Existing registration and notice journals
   provide the project pattern.
3. The contract-account path must obtain and record the isValidSignature verdict
   before taking the build plan's owner decision. Do not reread code after
   classifying it or silently accept a contract account. Preserve or explicitly
   reject an existing different accounts[296] listing.
4. Discovery must not present an unobserved status as a historical fact. Task9
   reconstructs both historical and current members through this path. Upcoming
   consent enforcement must preserve legacy policy replay explicitly while
   requiring observed consent on every fresh decision. Never rewrite old input
   bytes or default old consent to valid.

Affected integration points include run-state.ts saved-offer schema, run.ts
snapshot replay, slice.ts historical policy and trap.ts opening/terminal replay.
Root owns trap-side integration. The branch's typed-data domain, field order,
record keys and binary ABI match the official ENSIP28 draft, and digest rebuilding
uses the discovered child's namehash, so copied Beta proofs fail for Delta.

This was a pinned read-only review. It did not run tests, forks or chain calls.
The [official ENSIP28 draft](https://docs.ens.domains/ensip/28/) was consulted.
