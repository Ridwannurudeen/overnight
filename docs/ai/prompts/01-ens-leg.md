# Brief: ENSv2 lender directory (Sepolia)

## Project
Overnight is a treasury agent for ETHGlobal Agentic Markets (Start from Scratch track). It holds a
tokenised Treasury bill on Hedera testnet and little cash. When a bill falls due it borrows against the
bill instead of selling it, choosing among independent lender agents. It finds those lenders only
through ENSv2 names. Each lender publishes its terms as records on its own name and can edit only its
own records.

## Your task
Build the ENS side in this folder (`packages/ens/`). Write nothing outside it.

1. Verify how ENSv2 works on Sepolia from primary sources before writing code:
   https://docs.ens.domains/ensv2/overview , https://github.com/ensdomains/ens-cli and the ENSv2
   contracts repository under https://github.com/ensdomains . Take addresses and ABIs from official
   sources only. Never guess a function signature.
2. A TypeScript package (own `package.json`, npm, viem) with scripts that:
   - register a parent name on Sepolia through ENSv2;
   - create one subname per lender and set its records;
   - give each lender account the right to edit the records of its own name and nothing else, using
     ENSv2 Enhanced Access Control;
   - discover every lender starting from the parent name only (no hardcoded lender list or addresses
     of lenders) and return typed terms, rejecting a lender whose records are missing, malformed or
     whose name does not resolve;
   - show that lender A cannot change lender B's records.
3. Records per lender (use text records unless a published ENSIP gives a better standard key, and
   record which ENSIP and its status): rate in basis points, haircut in basis points, maximum
   principal in cents, maximum term in days, repayment preference, Hedera account id, lending
   contract EVM address on Hedera testnet, and a free text notice (a lender announcement). Add the
   agent text records from ENSIP-26 if the draft text supports it.
4. Export one function that other code can import: parent name in, list of lender terms and list of
   rejected names with reasons out.

## Testing
Prove everything on a local fork of Sepolia (anvil is at `C:/Users/gudma/.foundry/bin/anvil.exe`) with
fork-funded accounts. Do not broadcast to any real network. Stop any process you start by its PID,
never by image name. Write automated tests and run them.

## Keys and safety
A real run will read `SEPOLIA_PRIVATE_KEY` from `packages/ens/.env`. Add a `.gitignore` that excludes
it and provide `.env.example`. Never print a key. Do not open or read any other `.env` file anywhere.

## Rules
- Start from scratch: no code copied from other projects on this machine.
- No git commits, no attribution lines in code or comments.
- Keep it small: no UI, no extra abstractions.
- Finish with `NOTES.md`: what you verified with source URLs, what works on the fork, what is
  unverified, and the exact commands for the real Sepolia run, including the test ETH it needs.
