# Core financial replay review

Review the core branch read-only, including contract authority and settlement,
market signing and payment recovery, HTTP signing guards, writer leases,
private-file handling, ENS notice replay, trap reset and terminal checks.
Do not edit, run tests, build, read private journals or make live calls.

The initial pin is879ec1c. Review conditional extras and final publication
claims separately when those changes exist. An early core review is not final
release approval.

Re-review the frozen ledger fix after the finding: confirmed final status must
never change after a contradictory receipt read. Only a signed checkpoint may
advance to success or reverted. Verify that the regression uses an explicitly
temporary durable store, repeated fresh reloads and no second payable transfer.
Document the separate expired/unobserved native HCS attempt recovery limit
without inferring a disposition from404.
