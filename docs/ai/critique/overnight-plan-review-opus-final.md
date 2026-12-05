# Final pass on overnight-plan-delta-v2 (Opus, Sat 5 Dec, 12:15 WAT)

## What I ran
All of it was read-only in the repo:
- `git log`, `git diff --stat HEAD`, `git --no-optional-locks status --porcelain` (no `--ignored`) and `git show 7ef0315:<file>`.
- Greps of the work-in-progress gate files.

In scratch I ran v2's tripwire regex in Node. The accept-step pass cases below come from reading the rule against the code, not from a run; that code does not exist yet.

## What I checked
- **My 13 findings and the Missing list are in the text and correct.** C1 is deleted with latency kept, and the surplus reads "3 to 5%". The second feed is in Task 8, with one address for `deployMarket` and `observation.ts`. Task 10 has no hand-built request, and `probe-floor` is optional in Task 11. E0 has the exact bitmap, the ABI notes, the fork-test gate and one resolver per lender. `delta` carries beta's consent bytes, checked in `verificationProblem`. ENSIP-31 is the data record. The tripwire uses identifiers only, and the value edits come in the same commit as 6c.1. My cut order is copied exactly.
- **Bot wording, HCS floor and reason, and the `delta` rule in the Task 9 checklist are all present.**
- **The times are 1.75 h later for 6c and 6d, as stated.** Tasks 8, 9 and 10 keep my times.
- **Landing order against the repo.** HEAD is still 7ef0315. The uncommitted files are exactly v2's §1.1 list:
  - modified: `scripts/gate.ts`, `app/api/desk/setup/route.ts`, `services/repo/{abi,actions,mirror,rpc,setup,tx}.ts`
  - untracked: `services/overnight/{gate,gate-run,gate.test}.ts`

  The gate work-in-progress imports nothing from `params`, `accounts` or `market`. So 6c.1, 6c.2 and 6d touch no gate file, and §1.4 ("no live `accounts.ts` before 6c.1") is the right guard.
- **Accept step: sound.**
  - `fillRequest` has one call site, inside `fill` (`market.ts` L410 at 7ef0315). `fill` is reached from `start` (L516) and from the approval path (L841), so `lenderAccepts` inside `fill` covers every fill.
  - `lenderFor` (L149) maps the request's address to the signing role. For a `delta` request that role is beta, and beta's own name gives 485/9900, so the request is refused `rate-too-low`.
  - By the rule, the trap and guardian requests pass: bot to alpha at 8000/440, agent to beta at 9900/485, and the refinance at 8000/440.
- **Tripwire regex, run in Node.** It passes beta's notice, the calm notice, L1, L2, L3 and Task 11's calm sentence. It trips on the injection preset.
- **Other v2 additions are correct.** "9 bills at par is 9,000" is right. `market.ts` L260/L393/L410 match v2 §0.

## Remaining edits (exact, all small)
1. **§2 6c.2, `lender.ts`.** Replace "from the tick's discovery snapshot, never the offer the borrower picked." with: "from the offers snapshot of the tick that signs the fill (the opening tick for `start`, the approval tick's fresh snapshot for the approval path), matched on first label = signing role, never the offer the borrower picked. If that name is absent or its records do not decode, refuse `terms-unavailable` and cancel." Add to T5: "beta's own name absent from the snapshot is refused `terms-unavailable`."
2. **§2 E1, order sentence.** Replace "then merge the gate" with "then merge the consent check". "The gate" already means Task 7.
3. **§2 E1.** Append: "If `eth_getCode` on 296 is non-empty for a lender account, stop, record it and the `isValidSignature` result on 296, and take the decision to the owner. Never ship a verifier that skips the code check."
4. **§2 E4.** Replace "stays as a human note and is never parsed" with "stays a required human note (`records.ts` L109) and is never interpreted". It is required today.
5. **§0.** Replace "(already tested in `OvernightRepo.t.sol`)" with "(follows from the two reverts tested in `OvernightRepo.t.sol` near L736 and L751)".
6. **§3, after the table.** Add: "If Task 7 fixes and 6c/6d compete for Codex: 6c.1, then Task 7 fixes, then 6c.2, then 6d. 6d is dropped whole if Task 8 is otherwise ready." From 13:00 to 17:30 the one lane holds 4.25 h of 6c, 6d and E0 plus any Task 7 debugging.
7. **§3, after the cut order.** Add: "On one lane E1 to E4 happen only if the chain runs ahead of these times; the ENS lane is what makes them reachable."

## Still unverified
- vitest and Forge under the new values.
- The accept-step plumbing and T3 to T5, whose code does not exist yet.
- Role bits in the deployed Sepolia resolver (the E0 fork test).
- ERC-8004 code on chain 296 and `register` through Hashio.
- `eth_getCode` for Hedera ECDSA accounts.
- The Treasury XML field.
- Model read rates on L3 and on beta's notice.
- Everything live (Task 7 onward).
- Where Task 8 gets offers before Task 9. This predates v2: `public-runtime.ts` returns no offers without a stored ENS parent, and `scripts/slice.ts` is not written yet.

AGREE is conditional on the seven small edits above.
VERDICT: AGREE
