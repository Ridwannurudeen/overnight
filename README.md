# Overnight

A treasury agent that borrows cash against a tokenised Treasury bill, finds its lenders only through ENSv2 names, and reads each lender's written notice before it signs. The model reads the prose. Plain code decides the money.

Overnight runs on Hedera testnet and Sepolia. Every bill, dollar and loan in it is a test asset. Nothing here touches mainnet and nothing here is investment advice.

Live desk: https://overnight.gudman.xyz

## The problem

A treasury has payroll due today and its cash is tied up in short bills. It can sell the bills or borrow against them overnight. Borrowing is cheaper, but the cheapest lender is not always the safest one. A desk can lend at a low rate and keep the right to call the loan down to a tighter limit, and it may say so only in a paragraph of prose on its own page.

Overnight is a small, honest model of that choice. A borrower agent has 11 test bills and 9,500 dollars of payroll due. Three lenders are on offer. The agent has to pick one, and a plain rule that compares rates can pick wrong.

## What it does

1. **Finds lenders through ENSv2.** The parent name `overnight.eth` lives on Sepolia. Each lender is a subname (`alpha`, `beta`, `gamma`) with its own resolver. The records on a name carry the lender's account, rate, haircut, liquidation threshold and call floor, plus a written bulletin. No lender address is hardcoded in the agent.
2. **Cross checks every offer against the chain.** The haircut and threshold a name advertises must match the market contract on Hedera. A lender that advertises one number and enforces another is dropped before any price is compared. In the live data that lender is `gamma`: it advertises a 2 percent haircut while its on chain terms say 6.
3. **Reads the bulletin with a model, and decides with code.** The model turns a lender's prose notice into a structured claim: what changes, from when, with a quoted span of the notice as proof. Code checks that the quote really appears in the notice, that the time parses, and that the claim can only make the lender look worse (lower a threshold, raise a rate, or remove the lender). A notice that tries to give the reader instructions is treated as a reason to avoid that lender.
4. **Borrows against bills that never leave the treasury.** The bills are an Asset Tokenization Studio token on Hedera. A hold encumbers them inside the borrower's own account and names the repo contract as escrow and the lender as the only destination.
5. **Writes every decision to Hedera Consensus Service.** Each decision and each outcome is a message on one public topic, with the inputs, the reason and the transaction status.

## Three strategies, and how code decides

The trap is the point of the demo. Alpha lends at 4.40 percent and keeps a published call floor of 80 percent. Beta lends at 4.85 percent and never calls. Alpha then posts a bulletin saying that from a set time every borrower must hold bills worth at least 125 percent of the debt.

| Strategy | What it reads | Result in the modeled trap |
| --- | --- | --- |
| Cheapest now | Rates and on chain terms | Takes Alpha. The call arrives, the borrower cannot cure it, and the whole 10 bill hold is liquidated. |
| Never callable | Every structured record including the call floor | Takes Beta in this comparison. Avoids Alpha's call at a 45 basis point premium, including when Alpha posts nothing alarming. Other liquidation and repayment risks remain. |
| The agent | Everything above, plus the model's reading of the bulletin | Reads Alpha's bulletin, works out that Alpha would need 13 bills against the 11 it holds, and takes Beta. When the bulletin is calm, it takes Alpha at the lower price. |

The cheapest now bot reads every structured record (rate, haircut, threshold, call floor) and the chain. It skips only the prose bulletin. It is the same code path as the agent with one input missing, which is what makes the comparison fair. The never callable rule is computed and shown next to the other two. It is never executed.

The numbers, for the trap run: 11 bills of 1,000 dollars face, payroll 9,500 dollars, 10 bills pledged, 30 days. At par, even with all 11 bills pledged and no margin, 11 x 1,000 x 80 percent is 8,800 dollars, which is less than the 9,500 owed, so a borrower cannot cure by pledging more. That is a property of the arithmetic, and a test pins it.

## Architecture

```mermaid
flowchart LR
  subgraph Sepolia
    ENS[overnight.eth and lender subnames\nrates, terms, bulletin]
  end
  subgraph Agent
    D[Directory reader] --> P[Policy code]
    M[Model reader\nprose to structured claim] --> G[Quote and time checks]
    G --> P
  end
  subgraph Hedera testnet
    B[ATS bill token and hold]
    R[Overnight repo contract]
    F[Price feed]
    H[HCS decision log]
  end
  ENS --> D
  R -- on chain terms --> P
  F --> P
  P -- fill request --> R
  R --- B
  P --> H
  W[Public desk\nNext.js] --> H
  W --> ENS
  W --> R
```

- `packages/foundry` holds the repo and price feed contracts and their Foundry tests.
- `packages/ens` holds the ENSv2 directory: registration, record validation, discovery and the permission checks.
- `packages/nextjs` holds the policy, the baseline bot, the model reader, the lender accept step, the scenarios, the HCS audit and the public desk.
- The public site holds no signing keys. Writes are made by a local command line run by the operator.

## ENSv2, and why it carries weight

The ENS records are the only place a lender's rate, maximum principal and notice exist. The agent cannot borrow from a lender it cannot find there. Each lender has its own resolver with scoped roles, so a lender can write its own records and cannot write a sibling's. The live deployment shows this: all six directed attempts by one lender to edit another's notice are denied with `EACUnauthorizedAccountRoles`. These are `eth_call` simulations, so nobody paid gas to fail.

ENSIP-28 (Name Owned Accounts, a draft) is a planned extra for binding a Sepolia name to a Hedera account. It would require a lender's EIP-712 consent for its chain 296 account and reject proof copied from another name. The handoff does not establish that this extra is merged or that live consent writes are confirmed.

<!-- CODEX: keep this paragraph only if the E1 consent check has merged and live consent writes are confirmed. Otherwise delete it. Do not claim it in the submission if it is not live. -->

## Evidence

All of this is on testnet. Links are to HashScan, the Hedera mirror node and Sepolia Etherscan.

- **ENS directory (Sepolia).** `overnight.eth`, `alpha.overnight.eth`, `beta.overnight.eth` and `gamma.overnight.eth` resolve through the ENSv2 universal resolver. Sepolia receipts for the three lender resolvers and registrations are in [`docs/ai/report.md`](docs/ai/report.md) under "Task 9 complete".
- **A real borrow and repayment (Hedera).** The agent read Beta's name through ENS and borrowed 9,500 dollars (950,000 cents) against 10 bills at 4.85 percent. It repaid after 119 seconds and paid 127 cents of interest. The agreed loan term was 28 synthetic days. At the repayment block, outstanding principal was 0, all 11 bills were free and the agent's cash covered payroll plus the buffer. Every receipt and the five HCS messages are linked in the report under "Task 8b complete". This is an early repayment, not the 30 day cost shown in the trap numbers.
- **Decision log.** Decisions and outcomes are on HCS topic `0.0.11754099`. The desk reads them back from the mirror node.
- **Public desk.** The site shows the three discovered lenders, Gamma's mismatch rejection, the loans, the live feed and the HCS history, and has a box to try a lender notice.

<!-- CODEX: after two clean successful Task 10 runs, add the trap run here with loan ids, the margin call, the liquidation hash, the measured surplus and the agent's safe Beta loan. Until then the sentence below stays. -->

The full trap run (bot liquidated, agent safe) has not yet completed cleanly at the time of this draft. The report records the earlier attempt and why it did not count.

## Run it from a clean clone

Use Node 24.21.0 (the version in `.nvmrc`), Yarn 3.2.3 (committed under `.yarn/releases`), Foundry 1.7.1 and `make`. The `forge` command must be the Foundry binary, not the unrelated npm package named `forge`. The verified deployment compiler is Solidity 0.8.35+commit.47b9dedd. `foundry.toml` selects Cancun but does not pin solc, so select 0.8.35 explicitly for the contract tests.

```bash
git clone --recurse-submodules "<PUBLIC REPO URL>" overnight
cd overnight
node .yarn/releases/yarn-3.2.3.cjs install --immutable --mode=skip-build
npm --prefix packages/ens ci --include=dev --ignore-scripts
```

For an existing clone, run `git submodule update --init --recursive`. Skip lifecycle builds during installation; the Foundry workspace's install hook otherwise copies an environment template.

Build the contracts before running the web tests:

```bash
node .yarn/releases/yarn-3.2.3.cjs foundry:compile
```

The root script runs the Foundry workspace's `compile` script, which calls `make compile`; that Makefile target runs `forge compile`. This creates `packages/foundry/out`, which the web tests need. Without those artifacts, 11 web tests fail in a clean clone.

Run the verification gates from the repository root:

```bash
node .yarn/releases/yarn-3.2.3.cjs next:check-types
npm --prefix packages/ens run check
node .yarn/releases/yarn-3.2.3.cjs next:lint --max-warnings=0
node .yarn/releases/yarn-3.2.3.cjs workspace @sh/nextjs exec node --import tsx --test --test-concurrency=1 "services/overnight/**/*.test.ts"
node .yarn/releases/yarn-3.2.3.cjs foundry:test --use 0.8.35
(cd packages/ens && node --import tsx --test test/directory.test.ts test/discovery.test.ts test/funding.test.ts test/notice.test.ts test/private-file.test.ts test/records.test.ts)
node .yarn/releases/yarn-3.2.3.cjs next:build
```

The separate ENS fork gate is `npm --prefix packages/ens run test:fork`. It needs Anvil 1.7.1 and access to a Sepolia fork through `SEPOLIA_RPC_URL`. `npm --prefix packages/ens test` includes that fork gate. The mock contract suite above does not need a fork; the existing Hedera-only setup test is skipped there. It does not establish live Hedera behavior.

Start the desk with `node .yarn/releases/yarn-3.2.3.cjs next:dev`. A clean clone has no market journals or public state projections, so it starts unconfigured and does not automatically show the deployed lenders or loans. See the hosting runbook for the coherent keyless projections needed to read an existing deployment. Signing setup is a separate operator task.

To run the live scripts yourself you need an ECDSA Hedera testnet account with HBAR and a funded Sepolia account. Configure them privately in `packages/nextjs/.env.local`; the file is ignored by git. Never commit a key. The model reader needs `ANTHROPIC_API_KEY`. Without it the desk still shows records and decisions but cannot assess a new notice. Deployment of the public site is in [`docs/deploy.md`](docs/deploy.md).

## Limits, stated plainly

- **The bot is not a straw man, but it is a simple one.** It reads every structured record and the chain. It skips only the prose bulletin. A desk that calls loans without publishing anything first would catch the agent too. That is the priced risk of callable money, and the demo does not hide it.
- **The never callable rule is computed, not run.** In this comparison it avoids Alpha's call and costs 45 basis points more. Beta still carries price, maturity, repayment and contract risks.
- **The borrower key is the borrower's.** The agent holds the key for the test borrower account. Holds are time limited and expire.
- **Guardian and keeper limits.** The guardian approval step is a human style gate in code with a test account. There is no production keeper network.
- **The clock is synthetic.** Chain time is compressed so a 30 day loan finishes in minutes. One simulated day is 60 seconds. This is stated on the site wherever time appears.
- **ENS state moves.** Names are read at a snapshot block. ENSv2 on Sepolia can upgrade underneath us, and ENSIP-28 is a draft.
- **The code is unaudited.** The contracts have Foundry tests and an independent read. They have not had a professional audit.
- **Liquidation seizes the whole hold.** OvernightRepo is a new contract. Its full-hold liquidation rule was unchanged by the critique revision. Nine bills at par are 9,000 dollars and do not cover 9,500, so ten bills is the fewest that cover the debt. Liquidation takes the full ten bill hold, and the borrower gets no refund of the surplus. The modeled surplus is about 3 to 5 percent of the debt. A measured surplus from a clean live trap is not established in the report.
- **A model call can fail.** If the model is unreachable or returns something that does not pass the checks, the lender is avoided. The desk then shows "not assessed yet" rather than guessing.

## Built on a starter

Overnight starts from the MIT licensed `collateral-mobility` template in [`hedera-dev/hedera-finance-templates`](https://github.com/hedera-dev/hedera-finance-templates), built on Scaffold-HBAR. The template supplied the tokenised bill, the stablecoin setup, the hold based repo idea, the price feed shape and the first version of the contracts. The licences of both projects are in [`LICENCE`](LICENCE). Everything about lenders, ENS discovery, the callable desks, the lender accept step, the policy and baseline, the model reader and its checks, the HCS audit, the scenarios and the public desk was added for this event. The commit history shows which is which.

## How it was built

Overnight was built with AI coding tools under human direction, and the AI use is disclosed in [`docs/ai/README.md`](docs/ai/README.md). The outside critique and plan that shaped it, and what was accepted or rejected, are in [`docs/ai/critique-and-plan.md`](docs/ai/critique-and-plan.md).

## Links

- [Hedera Asset Tokenization Studio](https://github.com/hashgraph/asset-tokenization-studio)
- [ENSv2 documentation](https://docs.ens.domains/ensv2/overview/)
- [HashScan testnet](https://hashscan.io/testnet)
