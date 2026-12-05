# Task 6c.2 cold review brief

Read the agreed delta completely and review the callable-desk diff against
9be25a1. Work read-only, independently of the builder. Do not run tests/builds,
edit files, inspect private configuration/journals, call models, sign, push,
deploy or submit. Root owns full serial gates, browser QA and local commit.

Check ENS call-floor parsing/writing/defaults and exact request/loan floors.
The actual signing lender must use its own first-label name from the signing
tick's snapshot, with matching resolved/record identity, not the borrower's
selected alias. Missing or malformed own terms refuse and cancel. Fill at the
lender's own advertised rate when the request cap permits it. Compare the
pending floor during guardian revalidation.

Trace requested floor, accepted/refused reason, actual fill rate and receipt
statuses through HCS, cancellation, lost responses and cleared openings.
Inspect immediate and guardian paths, including repeated interruptions and
original-loan liquidation during refinancing. Existing recovery/race assertions
must remain meaningful. The fake market must match actual floor/refusal/replay
semantics. Never invent legacy proof or terms when changing durable schemas.

Check T3 trap, T4 calm twin with only Alpha's actual notice changed, and T5:
Alpha9900 refusal/collateral return; below-rate refusal; copied Beta address at
400 refusal; missing own Beta name; Alpha8000 accepted at440, including a higher
request cap. The pure floor-rule comparison must assess all offers at their
floor now and remain a displayed comparison with no executable actor. Preserve
the existing UI components and motion. Future6d/E0/feed features are out of scope.

Return exact actionable findings with source locations, or APPROVE with limits.
Review initial findings after test-first corrections and give the final verdict
only against the frozen candidate.
