# Review of overnight-plan-delta-v1 (Opus, Sat 5 Dec, 11:55 WAT)

What I ran: `git archive 7ef0315` into scratch. Ran the real `policy.ts` and `bot.ts` under Node 24 type stripping, with the `viem/ens` `normalize` stubbed to lowercase and hand-built offers (alpha 440, beta 485, gamma 250 with chain haircut 600 and threshold 9500) and the proposed params. A Sonnet sub-agent read contracts-v2 @07e55a0 (`PermissionedResolverLib.sol`, `PermissionedResolver.sol`, `EACBaseRolesLib.sol`), ENSIPs 24/25/28/31, ERC-7930 and the ERC-8004 README. Only read-only git ran in the repo (log, ls-tree, archive). No vitest or forge run. The ENS line numbers come from the sub-agent's read at 07e55a0, not mine.

## Findings

1. **Trap numbers: ACCEPT (verified on the real code).**
   - At prices 1000, 989.33 and 984.83, the agent takes beta: 10 bills, 3,839. Alpha is `insufficient-collateral` (threshold 8000, needs 13); gamma is `haircut-mismatch`. The bot takes alpha: 10 bills, 3,483. The calm agent takes alpha at 3,483.
   - After the on-chain call (payroll paid, 1 free bill), `decideBot` returns `refuse no-eligible-offer`.
   - Sweep over disc 300..600 step 25 and daysRemaining 0..91: the bot is always alpha/10 and the agent always beta/10.
   - The cure gap, computed against the contract liquidation line (`OvernightRepo.sol` L398-402, debt*1e10 >= 8000*p8*10) with cash plus the spare sold at full price, has a minimum of **40,001 cents** (par, day 0). Neither a second loan on the spare (at most 98% of price) nor price drift closes it.
   - Guardian sweep: `borrow 4 -> request-approval alpha, 6 bills, 550,036` at every price, as claimed.
   - Not a blocker: the trap holds at par, so the clock or discount uncertainty below cannot break it.

2. **C1 partial liquidation: CHANGE to deleted (not "optional").** `ceil(debt*1.05/price)` is at least 10 at every swept point (debt >= 950,000, price <= 1,000), so it releases **0 bills** in the demo. Delete C1 and the partial-execute steps of the Task 7 ATS probe (hold 2, execute 1, release 1). Keep the per-step confirm and mirror latency recording, because §1.5's rule for going below 60 s per day depends on it. This saves 2 h, a contract change, an optimizer build and a re-review.

3. **§1.3 surplus figure: CHANGE.** "3.95% to 4.75% of debt" does not reproduce. Across the sweep and loan days 0..30 it is **3.29% to 5.26%**. README: "about 3 to 5% of debt", plus the live figure from the run.

4. **Clock and `discountRateBps 422`: CHANGE.**
   - `DEMO.discountRateBps`, `billSecondsPerDay` and `billDays` have no consumer in `packages/nextjs` (grep: only `params.ts`).
   - The deployed feed takes `services/repo/constants.ts` L66 `DISCOUNT_RATE_BPS = 500` and L78 `SECONDS_PER_DAY = 10n` at desk setup (Task 7 gate, `actions.ts` L208/L696). `BillPriceFeed.secondsPerDay` is immutable (`BillPriceFeed.sol` L21).
   - `deployMarket` (`market.ts` L88-96) passes `ctx.desk.feed.address`, the Task 7 desk feed. So "set it at the Task 8 deploy" cannot happen as written.
   - Replacement text: "Task 8 deploys a second `BillPriceFeed` for `OvernightRepo` with secondsPerDay = DEMO.secondsPerDay, rate = H1 value or 422, maturity re-anchored per run; the Task 7 gate keeps the starter constants. One stored feed address is read by both `deployMarket` (`market.ts` L96) and `observation.ts` L141. H1's `setDiscountRate` and the Task 10 clock restart target that same feed. Delete the unused DEMO bill constants or wire them to this deploy."
   - 500 is inside the swept 300..600 range, so this is correctness of the claim, not of the trap.

5. **Callable desk enforced in the fill: ACCEPT the design, CHANGE the wording and scope.**
   - Borrower safety is on chain: the stored floor makes `scheduleMarginCall` revert below it (L352). Beta's floor equals its threshold (9900), so L352-355 make any call revert. A lying record can only cost the borrower protection it asked for, never more. This is the line to show judges, and `OvernightRepo.t.sol` L736-771 already tests both reverts.
   - "This is how rate already works" is false today. `market.ts` `projection` returns `rateBps: r.maxRateBps` (~L389), and `fill` signs `fillRequest(rid, r.rateBps)` with the lender key inside the borrower's flow (L410). No lender-side check exists.
   - Replacement for "fill adds the lender rule": "a lender-side `accept` step reads the lender's own ENS `rate-bps` and `call-floor-bps` at fill time; it refuses if floor > record or rate < record, and fills at the advertised rate."
   - This also stops `delta`-style impersonation from buying beta's cash at 4.00% if the consent check ever regresses. T5 must cover both rules.

6. **Task 10 "agent sends a 99% floor request to alpha": CHANGE.**
   - The policy can never emit it: the floor is always min(threshold, record), and alpha is rejected for collateral. It would be a hand-built, non-policy signed action on the minimum-submittable path, contradicting §1.1 and the guard's "signed actions come from decisions".
   - Replacement: "T5 offline (fakeMarket and Forge). The preview shows the lender's refusal reason. Optionally, at the Task 11 reset (11 free bills), a labelled `probe-floor` scenario step requests floor 9900 from alpha and cancels it. Never in Task 10."
   - Task 10 order becomes: calm twin on preview, alpha's notice, bot opens, agent opens, payroll, call, cure gap, liquidation.

7. **E0 role bits: ACCEPT, with exact values (CHANGE).**
   - Verified at 07e55a0: SET_ADDRESS 1<<0 (Lib L11), SET_TEXT 1<<4 (L16), SET_DATA 1<<24 (L43), admin = role<<128. `initialize` grants any bitmap, admin bits included (PR L119-123). `0x11` = ADDRESS|TEXT. Holding R without R<<128 cannot grant R (EACBaseRolesLib L31-34).
   - Exact grant: `(0x1000011n << 128n) | 0x1000011n` (`chain.ts` L14 `editRoles`).
   - `grantSetterRoles` is **already** in `abis.ts`. Add only `setData(bytes name,string key,bytes value)` to `resolverAbi`.
   - There is **no direct `data()` view**. Add `function data(bytes32 node,string key) view returns (bytes)` to `profileAbi` (`chain.ts` L16) and read it through `resolve`, like `text`.
   - On contracts-v2 `main`, SET_DATA is 1<<36. Gate: a fork test of `setData` and the bulletin-key grant against implementation `0x115eb5...` must pass, and `roles(root, lender)` must be asserted after `create`, before any Sepolia name exists.
   - `grantSetterRoles` ignores the name (grant is per key on the whole resolver). E3 is safe only because `chain.ts` L157 deploys one resolver per lender. Say so in the README and keep it that way for `delta`.

8. **ENSIP-28 (E1): ACCEPT, one CHANGE.**
   - Verified: domain {name "ENS Name Owned Accounts", version "1", chainId 11155111}, no verifyingContract. Type `Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)`. `accounts[296]` is decimal, value `abi.encode(address...)`. Proof key `accounts[296][<lowercase 0x>]`, value `abi.encode(uint256,bytes)`. ERC-1271 if the account has code, else ecrecover.
   - Change: give `delta` a copy of **beta's own consent bytes**, so the film shows `consent-invalid` ("signature bound to beta's node") rather than just "missing".
   - The check must live in `verificationProblem`, shared by the bot. Otherwise the bot takes `delta` at 4.00% and the trap breaks.

9. **ENSIP-25 / ERC-8004 (E2): ACCEPT.** The ERC-7930 string `0x0001 0000 02 0128 14 8004a8...bd9e` checks byte for byte. The README lists IdentityRegistry `0x8004A818...BD9e` for Hedera Testnet (L175-176). `register(string agentURI) returns (uint256 agentId)` exists.

10. **ENSIP-31 (E4): ACCEPT with one CHANGE.** Confirmed: a data record, `payment-preference`, where absence means no preference. A custom text record `xyz.gudman.overnight.repayment-preference` already exists (`records.ts` L11). Say whether E4 replaces it or mirrors it; do not ship two meanings.

11. **6d tripwire: CHANGE.** "Schema field names" must mean the camelCase identifiers only (`instructionAttempt`, `marginCalls`, `effectiveAt`, `confidenceBps`). Plain words like `quote`, `avoid` or `reason` can appear in a benign notice. A false hit on beta in the trap leaves no eligible offer and breaks Task 10. Add a test: beta's notice and the calm notice pass the tripwire.

12. **Value changes elsewhere: CHANGE (same commit as params).**
   - Edit BUILD-PLAN Task 10 reset "back to 12 free bills" to 11.
   - Edit Task 11 "400_000n (5 bills, 7 free) ... 200_000n ... about 600,033 ... 7 bills" to "300_000n (4 bills, 7 free) ... 250_000n ... 550,036 on day 1 ... 6 bills".
   - `market.ts` L262/L502 and `fakeMarket.ts` L306/L357 read `DEMO.thresholdFloorBps`; the plan lists them.
   - Test files with changed literals (rough grep): policy 13, market 12, assess 5, offers 2, scenario 1. Unrun.
   - No contract change needed for 6c.

13. **Timeline: CHANGE.**
   - Row 1 is already done: Task 6 was committed at 11:30 (7ef0315).
   - The 15:30 to 18:00 row holds about 3 h of work. Move the E0 fork test out of that row: it goes to the second lane, or to Codex by 16:00 (as in my timeline).
   - E1's verifier wiring is nextjs (`policy`/`offers`/`types`). A lane limited to `packages/ens` can deliver only the signer, record writer and a pure `verifyConsent()` in `packages/ens/src`; Codex wires the reason.
   - The owner must name the live-link host now, not by Sun 02:00: Task 12 is a VPS runbook and ENS judging requires the link.

## Missing from the plan
- Film and README must say the bot reads every structured record (rate, haircut, threshold, call floor) and skips only the prose bulletin. Otherwise "the bot is blind by construction" reopens the one-line-rule attack.
- The HCS record for each opening should carry the requested floor and the lender's accept or refuse reason. That is the auditable proof of the callable-desk rule.
- Checked: `offers.ts` builds offers from ENS discovery (`discoverLenders`, L10 and L65-67), so `delta` will be listed once it exists under the parent. That is why §1.4's ordering rule (no `delta` before E1 is green) is load-bearing. Put it in the Task 9 checklist, not only the plan.

## Cut order and timeline (mine)
C1 is deleted, not cut. First to go: H2, E4, H1, presets except the injection preset, E3, E2, E1, then Task 11 live. E3 moves behind H1 because the ENS prize text names "Enhanced Access Control to delegate record edits", while H2 repeats an extra already earned (HCS trail).

Times:
- 6c (values, T1/T2/T6, accept step, per-quote floor) by 14:00.
- 6d by 15:00, then Task 7 the moment the gate opens (2 h max).
- E0 fork test by 16:00.
- Task 8 by 19:30, Task 9 by 21:30.
- Task 10 by 23:30 (slack to 00:30).
- Task 12, then Task 11 and extras.
- 13/13b/14 by 03:00.

## Not verified
- vitest and forge under the new values.
- Role bits in the deployed Sepolia resolver bytecode.
- ERC-8004 code on chain 296 and `register` through Hashio.
- `eth_getCode` for Hedera ECDSA accounts.
- The Treasury XML field and the 4.22% rate.
- Model read rates on L3 and beta.
- T3 to T5, whose code does not exist yet.

VERDICT: DISAGREE
