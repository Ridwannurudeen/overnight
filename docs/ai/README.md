# AI use in Overnight

Overnight was built with AI tools under the direction of its owner, who set the idea, authorised the guarded live workflow and controls every signing key. This page says what the tools did and where the records are.

## What the tools did

- **Coding agent.** A coding agent (Codex) wrote and tested most of the code in this repository, ran the guarded testnet commands the owner authorised, and kept the build report in [`report.md`](report.md). Its work is split into briefs ([`prompts/`](prompts/)) and independent reviews ([`reviews/`](reviews/)). The commit history shows each change.
- **Planning and review.** A second assistant (Claude) helped the owner plan the build, wrote briefs, reviewed code and live evidence, and drafted the site redesign, the README and the submission text. The handoff records ENSIP-28 consent work on a separate branch and a request for a tested live guardian runner. These are separate from the verified core. Their final integration, review and live results are not established by this checkout; consult the report and handoff before claiming completion.
- **Outside critique.** The owner asked an outside model (Gemini) to attack the idea as a hostile judge, and asked a fresh review pass (Claude Opus) to check the plan against the real code. Both records, and the plan that came out of them, are in [`critique/`](critique/) and summarised in [`critique-and-plan.md`](critique-and-plan.md).
- **The product's own model call.** Inside the running desk, one Claude model turns a lender's written notice into a small structured claim. It cannot move money. Code checks the claim and makes every decision, as described in the main README.

## What the tools did not do

- They did not choose or independently control the keys. Authorised local commands load signing keys from ignored files on the owner's machine. The public site has no signing keys.
- They did not start a live action the owner had not authorised. Funding, registrations and transactions ran only after the owner opened a gate for them.
- The report records an authorised VPS deployment. GitHub push and final submission remain subject to the owner's explicit approval; neither is established as completed in the handoff.

## Evidence that the work was checked

- Core build tasks have independent cold reviews in [`reviews/`](reviews/), written by a reviewer that did not write the code. The handoff distinguishes preliminary consent review from merge approval and leaves later branches and live outcomes pending. No review of an earlier branch tip proves a later version.
- Test counts and live transaction links are in [`report.md`](report.md). Where a result is not yet proven, the report says so. The failed first trap run is recorded and not counted.
- The outside critique is kept whole, including the parts we rejected.

## Starting point

The project starts from the MIT licensed `collateral-mobility` template from Hedera. The main README lists what came from it and what was added.

## Commits and code

Commits and source files carry no tool attribution lines. The disclosure lives in these documents instead.
