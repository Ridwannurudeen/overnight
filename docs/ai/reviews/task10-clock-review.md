# Task 10 immutable clock review

An independent read-only context approved the four-file repair against
`c81bde4aeac6347d2444b26595c3fce4c50ac485`. The reviewed source-set digest is
`cef24e07a6c02d05a773c21c3d69e9ee6a2eebec6df125a4846abd04e26cd5a5`,
using sorted relative paths with lowercase file SHA-256, two spaces, path
and newline. Root reproduced this digest.

New UUIDs persist a version-2 clock and a 900-second margin deadline. Start,
maturity and deadline are saved together before the anchor. Unversioned runs
retain 600 seconds, including UUIDs reserved before their clock began. Their
new fields stay absent when serialized. Calibration constants and template
bytes remain unchanged. The original inflow fence remains 1740 seconds.

The reviewer traced the saved effective time through execution and replay,
including exact notice text, model assessment, openings, margin proof,
funding/signing guards, gap, liquidation, financial inventory and closure.
The stored closure intent must authenticate the same original effective time.

The review found one admission gap: the saved maturity could disagree with
start while the effective time remained valid. Root reproduced the missing
refusal first, then added the clock-pair check before reconciliation, reset
or anchoring. Missing and one-second-wrong maturities now refuse.

New tests cover legacy deadlines, missing version-2 deadlines, unchanged
calibration notice formatting, exact legacy closure bytes in a mixed journal,
and a fake scenario delayed to plus 650 that schedules and liquidates at its
saved plus-900 deadline. All new state is in memory or a unique temporary
directory. The reviewer cleared test isolation and the final source.

Root's test and build results are recorded in the report. This approval does
not restore the damaged local market journal, settle its original loans or
prove either of the two required fresh live runs. Signing remains suspended
until restoration and independent verification.
