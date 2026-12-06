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

## Follow-up at df8cb94

The pinned delta from36bf86e todf8cb94 materially fixes RPC chain identity,
height-pinned code/ERC1271 reads, the signed transaction checkpoint, original
hash/nonce replay and canonical readback of both records. Initial publication
stops on contract code and exposes the code, block and signature verdict.
Merge and live publication remain on hold for three findings:

1. An unsent saved checkpoint skips semantic checks on resume. Repeat resolver,
   existing listing, expiry and account-code checks immediately before first
   relay of the saved bytes. An already-known hash must only reconcile. Add a
   successful relay, interrupted replay and receipt-block mismatch regression.
2. An exported AccountObservation lacks its account and chain binding, allowing
   a caller to provide another account's code observation. Bind the observation
   to the verified account and chain. Require whole-byte hex; the current
   default isHex option also accepts odd-length strings.
3. Historical discovery, saved-policy replay, live activation and Web integration
   remain unfinished at this pin. Preserve old representations and policy;
   require actual consent observations for fresh decisions. Do not default old
   consent to valid. This commit has no production publisher caller or durable
   owner-stop recorder.

The follow-up was read-only with no tests, fork, network requests or live calls.
It is not approval of a later branch state.

## Ready-branch review at bd96bf4

Independent committed-source review remains HOLD. The CLI and Web wiring now
exist. An actually old serialized offer retains its absent consent field and
can replay unchanged. However, historical Task9 reconstruction uses discovery
without an account-chain reader, manufactures missing, and now rejects the
original Alpha/Beta expectations. Prospective publication cannot alter those
old blocks. Fresh policy also accepts an absent field. Preserve old bytes in
an explicitly historical path, and require an observed status for new decisions.
Root owns the saved-view/replay integration after Task10.

The interrupted first-relay and unbound-observation/odd-hex findings above are
unchanged at this pin. The publisher must recheck expiry, listing and account
code before first relay of an unknown saved hash; known hashes reconcile only.
Publication coverage still lacks successful relay, interrupted replay and
canonical receipt-block mismatch cases. The engineering lane retains those
publisher/verifier fixes. No E1 live write or merge is approved by this review.

The reviewer ran no tests or live calls. The root process must independently
run the final branch and integration gates when the corrected branch is ready.
