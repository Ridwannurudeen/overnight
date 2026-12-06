# Outside critique and plan revision

This page records how Overnight's plan changed after outside criticism. The records are supplied material: the owner asked other models to attack and check the plan, and the results were placed in [`critique/`](critique/). This page does not claim the coding agent called those models itself.

## What was asked, and of whom

1. **Hostile critique.** On Saturday 5 December the owner gave an outside model (Gemini) a prompt that asked it to act as a Hedera judge, an ENS judge, a DeFi practitioner, a security reviewer and a rival builder, and to criticise the idea without encouragement. The prompt is in [`critique/overnight-neon-critic-prompt.md`](critique/overnight-neon-critic-prompt.md) and the answer is in [`critique/overnight-neon-critique.md`](critique/overnight-neon-critique.md).
2. **Plan review against the real code.** A fresh Claude Opus pass checked a first plan change against the repository, ran the real policy and bot code on the proposed numbers, and sent back thirteen findings. Its two records are [`overnight-plan-review-opus.md`](critique/overnight-plan-review-opus.md) and [`overnight-plan-review-opus-final.md`](critique/overnight-plan-review-opus-final.md), the second ending in agreement on condition of seven small edits.
3. **The agreed brief.** The result is [`plan-delta-final.md`](plan-delta-final.md). Its section 7 lists what was rejected and why, and section 8 answers the review point by point.

## What the critique said

Its verdict was to sharpen aggressively, not to keep the idea as it stood and not to pivot. The ranked attacks were:

1. Nothing had run live yet: no real ATS bill, no real model call, no registered ENS name.
2. The trap was a straw man, its numbers contradicted each other, and the cheapest lender priced below the risk free rate.
3. ENSv2 was decorative: it copied data Hedera already held and used none of the agent related ENSIPs or real record level access control.
4. The model could be replaced by a regular expression, and the notice box could be prompt injected.
5. Contract and security holes.
6. A starter reskin with a slow demo clock.
7. All counterparties run by the builder.
8. Weak three minute demo.

## What we accepted

- **Run it live before polishing.** The build was reordered so that real Hedera and Sepolia execution came before more interface work. The completed borrow and repayment through ENS discovery is the result.
- **A fair trap with a lender side rule.** Alpha became a callable desk at 4.40 percent with a published 80 percent call floor, and Beta a non callable desk at 4.85 percent, so the price gap is 45 basis points. The critique had challenged the old pricing below the risk free rate. A new lender accept step refuses a request whose floor is higher than the lender allows, or whose rate is below the lender's own advertised rate.
- **Fix the cure arithmetic.** The borrower now holds 11 bills against 9,500 dollars of payroll, so that even pledging every bill at 80 percent cannot cover the debt. A test derives this from the contract's liquidation line.
- **A baseline bot that is fair.** The cheapest now bot reads every structured record and the chain, and skips only the prose. A third rule, never callable, is computed and shown but never run.
- **Real ENS access control.** One resolver per lender, with record level roles and denial tests (six directed attempts, six `EACUnauthorizedAccountRoles` denials on the live deployment).
- **Prompt injection handling.** A quoted span must appear in the notice, a tripwire can only remove a lender, and a notice that tries to instruct the reader is treated as a reason to avoid it. An injection preset is shown in the notice box.
- **A funded ECDSA testnet account and real model calls** before any more design work.
- **ENSIP-28 signed consent** for the link between a Sepolia name and a Hedera account, accepted as a planned extra, with review and confirmed live consent required before integration. The handoff does not establish it as merged or live.

## What we rejected, and why

- **Its sizings.** It proposed 11 bills at 9,000 dollars or 12 bills at 9,600 as uncurable. Both are curable at par, so we used 11 bills against 9,500, and a test shows it.
- **A contract enforced call rule.** The lender's protection is its own accept step. The borrower's protection is on chain, in the stored floor. A lying record can only cost a borrower a protection it asked for.
- **A numeric tripwire.** Identifiers and instruction phrases are tripped on, not numbers, which would have rejected honest notices.
- **A contract fix for full seizure.** Ten whole bills are the fewest that can cover the debt even at par. Nine at par are 9,000 dollars. A partial liquidation would release nothing, so the full-hold seizure rule in the new OvernightRepo contract was unchanged by this revision and the modeled surplus is disclosed.
- **Ten seconds per day.** We keep one simulated day at 60 seconds until measured latency allows a faster clock.
- **Treasury auction data for the rate.** It was stale. A live read of the daily bill rates was planned as conditional extra H1, but is not established as merged or live; the demo uses a fixed 4.22 percent discount rate, labelled as such.
- **HCS-14 beside ERC-8004** and **a public sandbox before the trap is live.**
- **A guardian that is not a single point of failure.** Not addressed. It is disclosed in the README.

## What the review of the real code changed

The Opus pass ran the real policy and bot on the new numbers and found the trap holds at every swept price (discount 3.00 to 6.00 percent). It also changed these points, all accepted:

- Partial liquidation and its live probe were deleted, since the formula releases no bill in the demo. Latency recording stayed.
- The liquidation surplus is "about 3 to 5 percent of debt", not 3.95 to 4.75. That is a modeled range; the report does not establish a measured surplus from a clean live trap.
- The demo needs its own second price feed with the demo clock. The starter's feed keeps its own constants.
- The lender accept step reads the signing lender's own name by label, not by address, so a name that copies Beta's address cannot buy Beta's price.
- The ENS resolver role bits are checked by a fork test against the deployed Sepolia resolver before any name is registered.
- The machine readable payment record is a data record. The text record stays a human note.

## What was cut or left open

Per the agreed cut order: HCS-14, a borrower subname, and a public MCP or A2A endpoint were cut. Which of the remaining extras shipped is listed in the README evidence section and in [`report.md`](report.md). A desk that calls loans without publishing a notice can still catch the agent, and this is stated as a limit.
