# Task 6d independent review

Brief: [6d-cold-review](../prompts/6d-cold-review.md). A fresh independent context
reviewed the frozen 22-file diff against e818fa7 and checked installed Zod 4.6.7
and Anthropic SDK 1.17.0 source.

**Final verdict: APPROVE. No unresolved findings.**

| Finding | Test-first correction |
| --- | --- |
| A legacy notice cache was validated after the web outbox could flush. Recovery can progress without loading offers. | Preflight the cache beside the run journal before a web flush; initialize the live run cache eagerly. Recognized old formats return fixed HTTP 409 guidance. Unrelated malformed objects remain generic, and pending audit bytes stay unchanged. |
| A cancelled or unfunded phase could select a retry ID under a different ladder level. | Compare its original immutable requirement before retry selection. Same-level reassessment can retry; L3 to L2 cannot reuse the phase. Missing or unknown levels throw explicitly. |
| Older malformed-output tests lacked the newly required fields and passed for the wrong reason. | Use valid ISO/quote calls and vary only the intended threshold, count or authority field. |
| Synthetic runtime cache tests did not prove raw provider fidelity. | Add an offline installed-SDK path preserving the original UTC spelling, quote and flags while normalized fresh/reopened decisions match. Runtime-only test doubles explicitly lack an original provider wire. |
| A whitespace-only runtime quote could satisfy notice.includes even though the model/cache codec rejected it. | Enforce nonblank saved evidence without trimming the original span; prove that the trap cannot send with blank evidence. |

The reviewer verified strict UTC/calendar checks, rejection of nonzero fractional
seconds, exact span binding, one HTTP attempt, independent instruction-flag risk,
cache replay, version guards and scenario binding. The cache preserves validated
provider fields and reapplies quote/tripwire checks on reads. The floor-rule
assumption is mathematical and creates no fictional quotation. Presets only fill
the editable preview; they do not publish or execute.

The builder reported 228 affected tests and 16 focused boundary cases passing,
plus types, lint, formatting and UI detection. The reviewer ran no tests and made
no edits. Root's full gates and browser checks are recorded in
[the report](../report.md). L3 has not passed real calibration; no live model or
funded outcome is established by these checks.

Root then passed all 263 web tests, types/lints, production build and the
isolated contract suite (142 passes, one existing Hedera-only skip). Browser
checks at 1440, 375 and 320 pixels found no horizontal overflow or page errors.
Presets did not submit, changed input cleared stale results, exact quotes were
displayed, and HTML-looking quote text created no image or execution. All preview
responses were synthetic/intercepted; no signing requests occurred. Root closed
the browser and QA server. An independent review of the full-page captures
approved all widths and confirmed retained sections and legible quoted evidence.
