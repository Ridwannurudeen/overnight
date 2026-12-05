# Task 8a independent cold review

Brief: [Task8a](../prompts/task8a-cold-review.md). The independent read-only
reviewer inspected the candidate against `8893ed6`, the adopted brief, installed
SDK 1.17 types and pinned Solidity/artifacts. It wrote no code and ran no tests.

**Final frozen verdict: APPROVE.** All 17 source paths and SHA-256 hashes matched
the final working-copy manifest. The final four-file corrections were re-read;
the other thirteen files retained their earlier reviewed bytes.

## Findings and corrections

- The SDK permits a null model on an ordinary message iteration. The first
  metadata parser rejected valid paid responses and accepted unknown iteration
  types. Regression cases now cover nullable primary/fallback metadata and
  unknown types; actual served model and fallback remain separate from the
  requested model. Contradictory saved success/failure attribution is refused.
- The new npm launcher loaded configuration before checking command approval.
  Its env-file flag was removed. Ambient GO and chain 296 are checked first;
  credential loading occurs under the canonical gate lease. A real isolated
  launcher test detects both configuration access and transport, with present
  and absent synthetic files. The protected Task 7 entry was not changed.
- Completed receipt lists could omit setup history. The runner now compares
  the full required operation histories, permits an already-associated account,
  ignores unrelated later setup IDs and rejects half-present completion records
  before writes. Initial completion derives its receipt snapshot from history.
- Interrupted funded stages could lose upstream evidence and initiate a new
  feed before encountering the old market. Stage consistency is checked before
  calibration or deployment. Pending scenarios with null active pointers are
  also rejected before the first preparation mutation.
- Setup postconditions now verify bill control-list membership and cash-token
  association at the completion block as well as balances, terms, mandate,
  signer identities and fresh Mirror IDs. Both observers reject matching
  starter-feed pointers as well as mismatched configured/market feeds.
- An unfinished calibration gap could redispatch a paid slot. Saved responses
  are now consumed as an exact chronological prefix. Gaps, wrong next slots
  and unused responses are refused; a valid interrupted prefix resumes without
  repeating its earlier calls. Selection is revalidated against all ten reads.

Root additionally found that canonical deployment identity was checked before
historical getters but not afterward. The final check includes the block hash,
code and transaction binding after getter/Mirror reads. The regression first
failed, then passed. Fixtures distinguish feed deployment, market deployment,
account completion and later activity, including changed mutable state.

## Verification boundary

Builder regressions failed before their fixes. Root runs the actual serial
verification and records its results in [the report](../report.md). This static
approval does not stand in for those gates or an independent security audit.

The code retains request/settings identities, provider response IDs, validated
wire evidence, actual served-model/fallback attribution and latency. Unknown
paid outcomes or financial hashes stop for reconciliation. The stage never
borrows and prepares only Beta, the agent and guardian. The dedicated feed uses
60 seconds per day and 422 bps; the starter feed/constants remain unchanged.

Real model extraction, the selected ladder, actual funding/ATS behavior,
historical RPC availability and public deployments remain unverified.
No real-network signing go was supplied. No push, live deployment or submission occurred.
