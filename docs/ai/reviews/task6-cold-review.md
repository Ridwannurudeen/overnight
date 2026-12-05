# Task 6 cold review

Brief: `../prompts/task6-cold-review.md`. A fresh independent read-only context
reviewed the full candidate and re-read every correction. It ran no builds or
tests; the main process owns serial verification. Final verdict: **APPROVE**.

Initial findings were fixed with failing regressions before production changes:

- Reload the authoritative store and notice cache at serialized CLI/web handoff.
- Preserve the canonical lender name of an outstanding loan, including refinance.
- Pin cash-plan revision across head selection and reads.
- Bind ENS evidence to the locally signed transaction hash and canonical receipt
  block; recheck sender, resolver, calldata, market and identity at that block.
- Suppress upstream SDK logging and sanitize legacy setup/action errors.
- Return complete preview action and assessment data, including amounts and terms.
- Reject unsupported CLI inflow/mandate handoff before flushing any outbox.
- Discard late previews after lender/text changes and show unknown pending state
  as unavailable rather than an invented absence.

The reviewer also approved desktop and phone screenshots of the actual empty
desk and explicitly labeled synthetic fixtures. A screenshot-only correction
reset scroll to zero before full-page capture so the preserved sticky header
did not obscure positions. No product change was required.

Main verification: 211 web tests without skips; web and ENS types; Next lint and
explicit service ESLint; production Next build; 35 ENS tests on local fork block
12275341 (56 local transactions, 12,455,108 gas); isolated Forge build/tests,
142 passed and one existing Hedera-only skip. An earlier default-tip ENS run
lost its local Anvil listener during seed nonce lookup before the first case;
its cause was not established. The exact candidate passed on the pinned block.

Browser checks used production localhost with signing go unset: actual missing
configuration, widths 1440/375/320, no horizontal overflow or console errors,
keyboard focus, dark/reduced-motion media, escaped malicious announcement text,
exact large bigint currency, masked token without local-storage persistence,
full hypothetical beta borrow, unavailable pending actor, and delayed alpha
response invalidated when alpha disappeared. Fixtures were intercepted only in
the test browser and visibly labeled synthetic. No live model or signing call.

One empty test directory, `%TEMP%/overnight-handoff-ttDSdc`, remains because
automatic approval review rejected its targeted deletion with only
`blocked by policy`. No bypass was attempted.
