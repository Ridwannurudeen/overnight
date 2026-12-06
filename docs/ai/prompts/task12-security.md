# Task 12 security review brief

Review the release prerequisites against `ef9c379`, read-only. No private-file
access, signing, source edits or server mutations.

Check the exact Next 15.5.29 and eslint-config-next pins and the parent-scoped
sharp 0.35.5 resolution. Inspect both lockfiles semantically for unrelated
upgrades. Verify the actual image optimizer resolves the intended native
dependency. Yarn must skip lifecycle builds to avoid the Foundry environment
template copy.

Check that the legacy account lookup accepts only testnet before fetching.
Its regression must cover omitted and case-folded testnet, and reject mainnet,
unknown and empty networks without a request. Review test isolation.

Source approval is separate from Linux native checks, production build,
state reconciliation and deployment. The owner now prioritizes Task 12 hosting
before completing the interrupted Task 10. Signing remains stopped until the
restored state agrees with the preserved journals, chain and HCS.
