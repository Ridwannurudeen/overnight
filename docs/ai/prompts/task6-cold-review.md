# Independent Task 6 review

Review the complete uncommitted API and Operate-screen candidate against Task 6
of the build plan and the binding decision design. Read actual code, tests and
installed Next/Anthropic/viem interfaces. No edits, builds or tests; the main
process runs serial gates. Never open actual environment, key, desk or state
files. Do not sign, broadcast, deploy, push or submit. Return APPROVE or concrete
FIX findings with source, severity and reproducible paths.

Check all five signing entry points: new tick/announce/approve plus legacy desk
action/setup. Missing, wrong or unset x-admin-token fails closed before body
consumption, operator/key construction or background work. Compare fixed-length
digests in constant time. Preserve same-origin middleware. Every real write also
checks the owner go, actual testnet identity and pending HCS outbox. ENS writes
must bind their actual lender signer/name and chain, with no missing-key fallback
to the directory owner. Do not accept a larger preview character limit as an ENS
UTF-8 byte allowance.

GET state is public and read-only, including with a pending outbox or an
unreconciled fill. It must not construct a signer, assess notices, create files,
flush HCS, call execute(wait/refuse), or follow lender URLs. Its five-second cache
and single flight must observe later CLI-published files after refresh. Inspect
fresh minimal file projections, pending actors independently, current cash plans
backed by confirmed payment/inflow receipts, and the shared observer's pinned
head, ID/phase race checks and lender refresh. Repaid and liquidated positions
come from actual pinned state, never inference from loan:null. Keep observation
metadata separate from the strict pure policy input.

POST preview can make only its quota-controlled assessment call. Validate its
streamed JSON bound, 2,000 JS-character limit, canonical current lender identity,
five requests/minute per verified IP (including cache hits), and 200 actual model
attempts per UTC day. Only trust an overwritten proxy header in the documented
loopback deployment; otherwise use a shared unknown bucket. Inspect durable
atomic reservation before outbound requests, restart/rollover, overlapping calls
at 199, bounded maps and SDK maxRetries=0. Cache the assessment by the lender/text
tuple for ten minutes, then re-observe and decide afresh even on a hit. Recheck
identity after a slow call; an absent or unverifiable held lender cannot be
rescued by address-only substitution. Refused calls cannot sign, mutate ENS or
write HCS. Cache hits can still serve at the daily cap.

Do not expose private Store/Context fields, arbitrary provider diagnostics or
signed bytes through JSON, exceptions or logs. Test both thrown provider errors
and rejection values. Use the shared classified discovery reasons. Verify HCS
success/revert/pending statuses and actual free/already-held bills are preserved
in the read model. Unknown or missing state is not a synthetic zero balance.

Review the UI as a working one-page product. Verify the two-sentence purpose,
actual lender terms/notices, selected versus eligible verdicts, shared policy
evidence for insufficient collateral, exact bigint currency/rate formatting,
both positions, real HCS/HashScan links, hypothetical preview, and token kept only
in masked component state. Render lender text as text. Operator errors must not
claim a declined request filled or promise cancellation by a passive tick.
Check light/dark contrast, keyboard/labels, 375px and 320px wrapping, reduced
motion and honest stale/error states. The authorized removal is only the old
Tour/Sandbox homepage mount and starter navigation links. Underlying components,
routes, shared provider/footer components and existing motion remain. The main
process owns before/after screenshots and browser validation.
