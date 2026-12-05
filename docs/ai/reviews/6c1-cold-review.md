# Task 6c.1 independent review

Brief: [6c1-cold-review](../prompts/6c1-cold-review.md). A fresh independent
read-only context reviewed the frozen candidate against4468b13.

**Verdict: APPROVE. No actionable findings.**

The reviewer checked the strict integer boundary against OvernightRepo.sol's
liquidation line and whole-day interest. At par/day0, the minimum shortfall is
950000 - 799999 - 10000 - 100000 =40001 cents. Lower prices and later loan days
cannot reduce it. T1 covers37076 price/day combinations; T2 covers1196 price
inputs and principal alone exceeds the880000-cent called threshold even at par
with all11 bills pledged.

The guardian assertions check day1, four then six pledged bills, seven free
before refinancing,550036 principal and all11 free after repayment at both
opening price and par. The revised Solidity fixture uses isolated11-bill
accounts, an explicit premature-liquidation error, a day10 call before maturity,
full seizure of the bot's10 pledged bills, and successful agent repayment on
day29. The test supplies the policy outcome; it does not parse prose.

Dependent mock changes preserve the cash-shortfall, forced-approval, immutable
hold, provider-failure and recovery checks. Only params.ts changes production
code. The floor7500, gamma, contracts, gate files and starter constants remain.
BUILD-PLAN's reset and guardian targets were already updated in4468b13; this
candidate clarifies ownership versus encumbrance and records the offline proof.

The review ran no tests or builds and made no edits. Its whitespace check passed.
Root's independent test results and remaining live limits are in
[the build report](../report.md). Static approval is not live execution evidence.
