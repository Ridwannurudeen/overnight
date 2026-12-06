# Task 10 immutable clock review brief

Review the four-file timing repair against `c81bde4`, read-only. Do not access
private files, sign, edit or start another builder.

The original payroll acknowledgement arrived at start plus 620 seconds. Its
600-second margin deadline required inclusion by plus 540, so the original
run could not complete. Use 900 seconds for genuinely new run UUIDs while
preserving the 600-second calibration, templates and all legacy run clocks.
The terminal inflow fence stays at plus 1740.

Check that the new deadline is saved atomically with start and maturity before
the anchor. Reject lost or inconsistent clock fields before reconciliation,
reset or signing. Preserve unversioned fields as absent, including a legacy
UUID reserved before its first clock. Authenticate closure intent against
its original effective time without modifying closure or terminal bytes.

Trace the exact deadline through notice formatting, assessment, both openings,
margin receipt, gas and signing guards, cure-gap proof, liquidation, inventory,
closure and completed replay. Review test isolation and legacy mixed-journal
serialization. Root remains the sole writer. Journal restoration separately
gates live recovery; source approval cannot clear that gate.
