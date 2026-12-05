Cold read-only review of Task 2 in the Overnight repository. Read docs/BUILD-PLAN.md
Task 2, Global Constraints and Review Focus, then inspect the complete uncommitted
diff and relevant surrounding source. You did not author this implementation.

Verify required threshold and prefix, UTF-8 byte budgets, whole resolver response
budget before decoding, fatal UTF-8 decoding, per-lender isolation, discovery
block-hash retry (three attempts), and durable CLI registration recovery. Attack
interruption windows before/after proxy deployment, commit, approval and reveal;
unknown sends must not be blindly repeated. Check checkpoint permissions,
validation, owner/name/chain binding and absence of secret values in logs or git.
Check tests exercise boundaries and real local-fork resume, not just mocks.

Never read .env files, .desk.json, .overnight.json, registration checkpoint files,
or keys. Source references to those files may be read. No file edits, memory
writes, builds, tests, signing, broadcasts, deployment, commits, pushes or
submissions. Do not run the plan runner. Use source and installed definitions.
Return APPROVE or FIX, with actionable findings, severity, exact file/line and
reproduction. Separate genuine defects from optional style. Preserve scope and
do not reduce requirements because of time or resources. Verify first and attack
your own conclusions at maximum reasoning depth.
