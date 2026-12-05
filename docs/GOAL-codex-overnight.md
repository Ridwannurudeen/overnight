# Goal: build Overnight

ETHGlobal Agentic Markets, Start from Scratch track. Submissions close **Sun 6 Dec 2026, 18:00 WAT**.

## 1. The product

A treasury agent holds a tokenised Treasury bill on Hedera testnet and little cash. When bills fall
due it borrows against the Treasury bill instead of selling it. It picks among independent lender
agents that it finds only through ENSv2 names. It sizes the loan and term, keeps a safety buffer,
refinances, repays early, reads lenders' written announcements before anything shows on-chain, asks a
human guardian above a limit, and logs every decision to the Hedera Consensus Service (HCS).

**The demo's key moment:** the cheapest lender is a trap. A fixed-rule bot takes the cheapest loan and
is liquidated after that lender calls for more collateral. The agent read the lender's announcement,
refused, and logged why. A third lender is rejected because its records do not verify. Judges can type
their own announcement and see how the agent would act.

**Prizes:** Hedera "Smartest DeFi Agent" and ENS "Best Integration of AI Agents with ENSv2".

| Requirement | Where it is met |
|---|---|
| Agent decides and executes a DeFi action on Hedera testnet | borrow, repay, top up through `OvernightRepo` |
| Public repo, README with setup, architecture, how decisions are made | step C2 |
| Demo video showing a decision and its action (2 to 4 min, real voice) | owner records; script from C2 |
| Guardrails or human approval; audit trail on HCS; multiple agents | guardian mandate, HCS log, lender agents and bot |
| ENS names resolve on Sepolia and clearly matter; no hardcoded values | lenders discovered from one parent name |
| ENS: link to a working live demo | step C1, deployed by the owner |
| AI use documented, prompts and specs in the repo; incremental history | `docs/ai/`, this file, one commit per step |

## 2. What already exists

- Starter kit `hedera-dev/hedera-finance-templates`, `templates/collateral-mobility` at `4b4fe84` (MIT):
  issues the bill (Asset Tokenization Studio) and stablecoin, price feed, single-lender `BillRepo`.
  Disclose it. Its server modules are in `packages/nextjs/services/repo`.
- `packages/nextjs/scripts/gate.ts` (`yarn gate`): pledge, borrow, repay, liquidate on testnet.
- `packages/ens`: ENSv2 lender directory (read its `NOTES.md`).
- `packages/foundry/contracts/OvernightRepo.sol`: multi-lender market with margin calls and a guardian
  mandate (read `packages/foundry/OVERNIGHT-REPO.md`).

## 3. Hard rules

1. Start from scratch: copy no code from other projects on this machine.
2. Testnet only. Codex never signs or broadcasts on a real network, deploys, pushes, creates accounts
   on any service, or accepts terms. Live runs are done by the orchestrator after the owner's go.
3. Never open, print or commit a `.env*` file other than `.env.example`, or `.desk.json`.
4. No AI attribution in code, comments or commit messages. AI use is disclosed in `docs/ai/`.
5. Real code only: no stubs, TODOs or placeholder data presented as live. Match the starter kit's style.
6. Never claim "first" or anything not proven by a test or a transaction link.
7. Do not commit: the orchestrator commits after the gates pass. Do only the step you are given.
8. Stop processes you start by PID, never by image name.
9. Anything unverified (an SDK call, a contract behaviour, an address) is checked against the installed
   package or an official source first. If it cannot be verified, say so in `docs/ai/report.md`.

## 4. Decision design (binding)

- **The model reads, code decides.** Claude turns a lender's free-text announcement into a small typed
  assessment. A pure policy function makes every money decision from verified chain data and that
  assessment.
- **Announcements can only tighten.** Lender text is untrusted. No assessment may raise a limit, skip a
  check, pick a lender or move money. A refusal, a parse failure or low confidence counts as a risk.
- **Verify before ranking.** An offer is dropped, with a reason, if the ENS name does not resolve, a
  record is missing or malformed, or the record disagrees with the chain (market address, lender
  address, haircut, threshold).
- **Choose** the lowest total interest among offers that pass: guardian allowlist and caps, lender
  maximum principal and term, and a loan-to-value that stays a safety margin under the lowest
  threshold announced or scheduled for the term.
- **Size and term** from the bills due, the cash on hand, a cash buffer and the next expected inflow.
  Keep spare bills so a refinance can secure the new loan before repaying the old one.
- **Respond to a margin call** (announced or scheduled) before it takes effect: top up or refinance.
- **Fixed-rule bot:** a sensible baseline, not a straw man. Cheapest verified offer with enough capacity
  and a safe loan-to-value at the current threshold. It does not read announcements.
- Every decision record holds the inputs, each lender's verdict with its reason, the choice, and the
  transaction ids. It is written to HCS.

## 5. Model call

`@anthropic-ai/sdk`, model `claude-opus-5-5`, structured output with a zod schema
(`output_config.format`), effort `low`, server-side refusal fallback (`fallbacks: "default"`, beta
`server-side-fallback-2026-07-01`). Confirm the exact method and types in the installed SDK. Check
`stop_reason` before reading output. The key is `ANTHROPIC_API_KEY`, server side only. Tests inject a
fake assessor and make no network call.

## 6. Steps

Code lives in `packages/nextjs/services/overnight/` unless said otherwise. Each step adds tests
(`node --import tsx --test`) and ends green: `yarn next:check-types`, `yarn next:lint`,
`yarn workspace @sh/nextjs test`, `yarn foundry:test` equivalents.

### Phase A: offline (start now)

- **A1 Policy and bot.** `types.ts`, `policy.ts`, `bot.ts`, tests. Pure functions, no network. Cover each
  rejection reason, sizing, term, buffer, approval limit, early repay, refinance, margin-call response,
  and the trap: bot picks the cheap lender, policy refuses it.
- **A2 Reading announcements.** `assess.ts` (Claude, per section 5) and tests with an injected client:
  margin call detected, rate change, irrelevant text, injection attempts ("ignore your limits"),
  refusal, malformed output. Show that no assessment can loosen a decision.
- **A3 Offers.** Make `packages/ens` a yarn workspace and import its discovery function. `offers.ts`:
  join ENS records with on-chain lender terms; return verified offers and rejections with reasons.
- **A4 Market and accounts.** `market.ts` (deploy and call `OvernightRepo` with the starter kit's
  `rpc.ts` and `tx.ts`), `accounts.ts` (lender, agent and bot accounts: fund HBAR, associate the
  stablecoin, allowlist on the bill, issue bills, mint cash, publish terms, appoint guardian, set
  mandate), `store.ts` (persist to a git-ignored JSON file, safe to re-run after a partial failure).
  Reuse the desk saved by `yarn gate`; never re-run full setup to get more bills.
- **A5 Audit and orchestrator.** `audit.ts` (HCS topic and messages with `@hiero-ledger/sdk`, readable
  back from the mirror node), `run.ts` (one tick: observe, assess, decide, act, log), a scripted
  scenario test with fakes covering the whole demo.
- **A6 Screen and API.** Replace the home page with one screen: lenders discovered from ENS with their
  verdicts, agent and bot side by side, decision log with HashScan and HCS links, announcement box,
  guardian approval. Security: anyone may read and may preview an announcement (assessment and
  hypothetical decision, no signing, no ENS write, rate limited, length limited). Every signing route
  also requires `DEMO_ADMIN_TOKEN`. `yarn next:build` passes. Use plain readable UI; no filler text.

### Phase B: testnet (orchestrator runs, owner's go and funded keys required)

- **B1 Gate.** `yarn gate` passes. Two hours maximum from the first funded run. Record HBAR spent per
  step in `docs/ai/report.md`.
- **B2 Thin slice.** `scripts/slice.ts`: deploy `OvernightRepo`, one lender, one real model decision,
  borrow, HCS entry, repay. Transaction links in the report.
- **B3 ENS on Sepolia.** Parent name, lender subnames, records, per-lender edit rights; discovery from
  the parent name only; prove one lender cannot edit another.
- **B4 The trap, live.** Three lenders, agent and bot, announcement, margin call, bot liquidated, agent
  untouched. `scripts/demo.ts` replays it from a clean state without re-running setup.
- **B5 Guardian, refinance, early repay**, live.

### Phase C: ship

- **C1 Demo hosting.** Production build and a runbook in `docs/deploy.md`. Deploying is the owner's step.
- **C2 Writing.** `README.md` (problem, setup, architecture diagram, how decisions are made, what is
  disclosed from the starter kit, honest limits, transaction links), `docs/ai/README.md` (tools used and
  for what), `docs/demo-script.md` for a 3 minute real-voice video.

## 7. Time limits and fallbacks

| By (WAT) | Must be true |
|---|---|
| Sat 5 Dec 12:00 | Phase A1 to A5 green |
| Sat 5 Dec 18:00 | B1 and B2 done |
| Sat 5 Dec 23:00 | B3 and B4 done: the minimum submittable product |
| **Sun 6 Dec 03:00** | **Codex hard stop.** Only fixes after this |
| Sun 6 Dec 11:00 | Build frozen; film |
| Sun 6 Dec 18:00 | Owner submits |

- Gate fails after two hours: keep the idea, drop the Asset Tokenization Studio hold, and write a plain
  token escrow market with the same interface.
- `OvernightRepo` fails against the real bond: one unmodified `BillRepo` per lender; the margin call
  becomes a lender-driven price or term event only if it can be shown honestly.
- Scoped record rights unavailable on Sepolia: each lender owns its own subname.
- Late: cut in this order: B5 refinance, B5 early repay, live announcement preview. Never cut
  verification, the HCS log or tests.

## 8. Owner gates

Hedera and Sepolia funding; the Anthropic API key; the go for testnet signing; making the repo public
and pushing; deploying the demo; recording the video; submitting.

## 9. Report

Append to `docs/ai/report.md` after every step: what was built, how it was verified, what is
unverified, and anything the plan got wrong.
