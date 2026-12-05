# Overnight ENSv2 lender directory

Verified on 2026-12-05. All transaction execution during development was against a local Anvil fork. No transaction was broadcast to Sepolia or another real network. All project files were created inside `packages/ens/`; no commits were made.

## Verified sources and deployment

- [ENSv2 overview](https://docs.ens.domains/ensv2/overview/): names form a registry hierarchy; registry entries point to subregistries and resolvers.
- [Enhanced Access Control](https://docs.ens.domains/ensv2/enhanced-access-control/): roles are resource scoped, with contract-wide root roles and separate admin roles.
- [Permissioned Resolver](https://docs.ens.domains/ensv2/permissioned-resolver/) and [indexing](https://docs.ens.domains/ensv2/indexing/): current resolvers use DNS-encoded setters, profile reads through `resolve`, and plaintext labels in registration events.
- [Official CLI](https://github.com/ensdomains/ens-cli/tree/9aa8a8cc3d5804b0c094babce135fed3089646c2), particularly [deployment configuration](https://github.com/ensdomains/ens-cli/blob/9aa8a8cc3d5804b0c094babce135fed3089646c2/src/lib/contracts.ts), targets the October 1, 2026 Sepolia deployment. Its preview is experimental. The CLI was researched, not installed or invoked for transactions.
- [Official October deployment artifacts](https://github.com/ensdomains/contracts-v2/tree/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/deployments/sepolia) are pinned at `07e55a056f5b6a9c90119f501bdd05714e67dddd`. `contracts-v2/main` resolved to an older June deployment during verification; its addresses/ABIs were not used.

`src/abis.ts` contains selected entries extracted directly from those official artifact ABIs: `ETHRegistrar.json`, `UserRegistryImpl.json`, `PermissionedResolverImpl.json`, `VerifiableFactory.json`, `UniversalResolverV2.json`, and `MockUSDC.json`. `src/deployment.ts` contains artifact addresses and the factory receipt's deployment block, **11,820,318**. Profile query signatures are verified in [AbstractRecordResolver.sol](https://github.com/ensdomains/contracts-v2/blob/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/src/resolver/AbstractRecordResolver.sol), which handles the published `text(bytes32,string)` and `addr` profiles.

| Contract | Sepolia address |
| --- | --- |
| Universal Resolver proxy | `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` |
| RootRegistry | `0xb458d6a3a77919449d03e7a6903c26827c1ec43f` |
| ETHRegistry | `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` |
| ETHRegistrar | `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3` |
| VerifiableFactory | `0xda70306c98e97ece36f997a21368e53298572991` |
| UserRegistry implementation | `0x9bd8a88719068d09ecee662f36c0e3856708366a` |
| PermissionedResolver implementation | `0x115eb53f0c60696633855f90b138178fb40b2b2c` |
| Mintable mock USDC | `0x240b0316df57887dbbe58b586508b19e633a14aa` |

Before operating, the package checks chain ID **11155111**, `isENSv2()`, `ROOT_REGISTRY()`, the root's `eth` pointer, and the registrar's `ETH_REGISTRY()`. Changes to these checked pointers fail closed; implementation upgrades behind unchanged addresses are not automatically detected and require re-verification. Resolver and registry proxies are deployed through the official factory's `deployProxy`, using its `predictProxyAddress` view rather than a guessed CREATE2 formula.

Registration uses the official [ETHRegistrar](https://github.com/ensdomains/contracts-v2/blob/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/src/registrar/ETHRegistrar.sol) commit/reveal flow and ERC-20 approval/payment. Fork reads confirmed a **60-second** minimum commitment age, **86,400-second** maximum age, and **2,419,200-second** minimum registration duration. This package registers for **31,536,000 seconds** (one year).

## Records and validation

| Returned field | Record | Standard/status |
| --- | --- | --- |
| `rateBps` | Text `xyz.gudman.overnight.rate-bps` | Application convention over ENSIP-5 |
| `haircutBps` | Text `xyz.gudman.overnight.haircut-bps` | Application convention over ENSIP-5 |
| `maxPrincipalCents` | Text `xyz.gudman.overnight.max-principal-cents` | Application convention over ENSIP-5 |
| `maxTermDays` | Text `xyz.gudman.overnight.max-term-days` | Application convention over ENSIP-5 |
| `repaymentPreference` | Text `xyz.gudman.overnight.repayment-preference` | Application convention over ENSIP-5 |
| `notice` | Text `notice` | ENSIP-5, Final |
| `agentContext` | Text `agent-context` | ENSIP-26, Draft |
| `agentEndpoints` | Optional texts `agent-endpoint[a2a]`, `[mcp]`, `[web]` | ENSIP-26, Draft |
| `account` | ETH `addr` record, coin type 60 | ENSIP-1, Final |
| `hederaAccountId` | Multichain address record, coin type **3030** | ENSIP-9, Final; official HBAR codec |
| `lendingContract` | Multichain address record, coin type **2147483944** | ENSIP-9/ENSIP-11, Final; Hedera testnet chain 296 |

Sources: [ENSIP-1](https://docs.ens.domains/ensip/1/), [ENSIP-5](https://docs.ens.domains/ensip/5/), [ENSIP-9](https://docs.ens.domains/ensip/9/), [ENSIP-11](https://docs.ens.domains/ensip/11/), [ENSIP-26](https://docs.ens.domains/ensip/26/), [official HBAR encoder](https://github.com/ensdomains/address-encoder/blob/master/src/coin/hbar.ts), [Hedera chain IDs](https://docs.hedera.com/evm/development/json-rpc.md).

The Hedera numeric account uses 20 bytes: big-endian 4-byte shard, 8-byte realm, 8-byte account number. The lending contract's actual EVM address is supplied separately; it is not derived from the numeric account ID. The two standard address records avoid inventing Hedera text keys.

All financial text integers must be canonical unsigned decimal strings. Rates must fit a safe JS integer; haircut is 0–10,000; term days and principal cents must be positive. Principal cents are returned as `bigint` to preserve exactness. Repayment preference is required lender-defined text. No APR, compounding rule, settlement currency, or repayment execution is inferred from it. Notice and context must be nonempty. Hedera IDs must fit the codec's integer widths; ETH and contract addresses must be nonzero, valid 20-byte addresses.

[ENSIP-31 (Draft)](https://docs.ens.domains/ensip/31/) was also reviewed: its binary `payment-preference` data record lists ERC-7930 asset/chain identifiers. It does not encode general loan repayment conditions. This package retains lender-defined repayment text; no repayment-token contract identifier was supplied or invented for a structured asset preference.

ENSIP-26 defines unstructured context and protocol-tagged endpoint URLs; it does not require an ERC-8004 schema. No unmerged proposal fields or fabricated agent registrations are included. This directory accepts HTTP, HTTPS, and IPFS endpoint URLs; absent endpoints are allowed. Only publish endpoints actually operated by the lender. Text and endpoints are returned as data, not followed or executed.

## Ownership, permissions, and discovery

The directory owner creates a UserRegistry and retains the parent and child registry entries. Each lender gets its own PermissionedResolver proxy, initialized with **only `0x11`** (`ROLE_SET_ADDRESS | ROLE_SET_TEXT`), with no admin, link, upgrade, registrar, or registry-pointer permissions. The lender's initial records are initialized atomically during proxy deployment.

The active [PermissionedResolver](https://github.com/ensdomains/contracts-v2/blob/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/src/resolver/PermissionedResolver.sol) scopes EAC by record argument, not by DNS name. Consequently these resolvers must remain separate: a lender can store another DNS name in its own resolver, but that has no authority over that other name. The fork tests demonstrate this shadow write leaves the other lender's authoritative records unchanged. The directory owner remains trusted to admit/remove lenders and change registry pointers; this is not an immutable directory.

`discoverLenders(parentName)` follows the live hierarchy to the parent's subregistry. It finds that registry's deployment via indexed `ProxyDeployed` events from the pinned factory, then scans the registry's `LabelRegistered` events. Both scans use contiguous ranges of at most 1,000 blocks. There is no lender manifest, local address list, or subgraph. Candidates are deduplicated, sorted, and revalidated against one captured block: ancestor registration status, direct resolver pointer, Universal Resolver result, ETH resolution, and every required record. An additional `hasAddr` query requires an explicitly stored Hedera testnet contract address, so a generic EVM fallback cannot disguise its absence. Deleted/expired entries are reported as rejected. Invalid parent configuration and incomplete event retrieval throw rather than returning an apparently complete list.

Coverage is **every registered direct child of the current subregistry**, for directories deployed by this package's pinned factory. This does not enumerate wildcard names, arbitrary external registries, or descendants below each lender. Replacing the parent's subregistry changes the directory's membership. Discovery requires historical event access, but not historical account state; the public RPC's pruned `eth_getCode` history was encountered and that approach was removed.

Fresh cryptographic deployment salts allow retries after partial setup and recreation with another lender account. An interrupted run can leave unreferenced proxies and unused commitments, costing additional gas. A completed registration is not repeated automatically. Keep the owner key separate from lender keys.

## Import and local verification

```ts
import { discoverLenders } from "@overnight/ens";

const { lenders, rejected } = await discoverLenders("your-parent.eth");
// Optional second argument: { rpcUrl: "http://127.0.0.1:8545" }
// lenders: LenderTerms[]; rejected: { name: string; reason: string }[]
```

`npm run build` generates the package's JS and declaration entrypoints. The imported function reads `SEPOLIA_RPC_URL` or the default public Sepolia RPC; it does not load a key or `.env`. CLI scripts load only this package's `.env`. CLI JSON represents `bigint` values as decimal strings.

From this folder, in PowerShell with Node 24+ and npm:

```powershell
npm.cmd ci --cache .npm-cache --no-audit --no-fund
npm.cmd run check
npm.cmd run build
npm.cmd test
```

`npm test` reads the current upstream block and starts `anvil` from `~/.foundry/bin` pinned to that block on a dynamically chosen loopback port, with chain ID 11155111, no printed dev accounts, and storage caching disabled. It generates ephemeral accounts in memory, funds them through `anvil_setBalance`, mints the official mock payment token locally, and advances fork time for commit/reveal. It stops its own Anvil child by PID in teardown. There is no public-network write transport in the tests.

Optional test settings are `ANVIL_PATH`, `SEPOLIA_RPC_URL` (fork upstream), and `SEPOLIA_FORK_BLOCK` (explicit reproducible snapshot). The initial successful runs used block **12,273,458**. Publicnode subsequently rejected an archive lookup at that snapshot with `Archive requests require a personal token`, so the harness now defaults to a fresh block. Replaying an older evidence block requires an RPC that serves its historical state. The fork harness does not load `.env`; its read-only CLI subprocesses can load this package's `.env` if present, but inherit an empty signing key and use an explicit loopback RPC.

Verified with Node **24.22.3**, npm **11.19.1**, viem **2.58.10**, TypeScript **7.0.2**, and Anvil **1.7.1**. The final build and typecheck passed, and the automated suite passed **14 tests**, including 10 fork scenarios at Sepolia block **12,273,602**:

- Parent commit/reveal, child creation, and every record through the active Universal Resolver.
- Own-record changes, endpoint removal, and a mined A-to-B transaction with `status: reverted`; B's terms stayed identical.
- Denied role escalation, sibling creation, sibling resolver changes, and parent subregistry changes.
- New lender discovery and rejection of missing, malformed, unresolved, unwired, removed, and expired names.
- Duplicate registration-event handling, recreation with another account, and discovery after subregistry replacement.
- Rejection of a missing Hedera contract record even when a generic EVM address fallback exists.
- CLI quote, discovery, and isolation simulation against the explicit fork RPC.

The passing run used **40 local transactions**. Initial mint + parent + two lender entries used **2,426,894 gas** (10 transactions); the complete test lifecycle used **10,213,149 gas**. Exact gas varies slightly with generated addresses. `.fork-evidence.json` is generated only when every fork scenario and the unauthorized-transaction proof succeeds; it records the fork block, local hashes, runtime code hashes, gas, and Anvil PID. These transaction hashes exist only on the stopped local fork, not a public explorer. Test Hedera identifiers/contract addresses and example.com endpoint URLs are fixtures, not claimed deployments.

## Real Sepolia commands — prepared, not executed

Real writes require `--broadcast`. Run these only when ready to send Sepolia transactions. Never send to mainnet. Use separate owner, lender A, and lender B accounts.

**Funding:** obtain approximately **0.02 Sepolia ETH for the owner**, plus **0.005 Sepolia ETH for each lender** to cover later edits. This is a budget, not a live fee quote: the measured initial setup at 2 gwei would cost about **0.004854 ETH**. Higher fees or retries need more. Registration is additionally paid in the official mintable mock USDC, not ETH. For the long fixture label, the fork quoted **8,000,021 raw units (8.000021 mock USDC, 6 decimals)** for one year. Always obtain a fresh quote for the chosen name; shorter labels can cost more. The [official mock source](https://github.com/ensdomains/contracts-v2/blob/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/test/mocks/MockERC20.sol) exposes permissionless `mint(address,uint256)`.

1. Create this folder's `.env` from `.env.example` and privately enter the **owner's** `SEPOLIA_PRIVATE_KEY` and desired Sepolia RPC. The key must have the `0x` prefix. `.gitignore` excludes `.env` and its variants. Never paste keys into commands or logs.
2. Copy `lender.example.json` to `alpha.json` and `beta.json`. Fill both empty Hedera identifiers with each lender's actual testnet values and adjust terms/context. Add implemented agent endpoints if available. The blank example deliberately fails validation until filled.
3. Run:

```powershell
$parent = "overnight-lenders-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()).eth"
$lenderA = Read-Host "Lender A Sepolia address"
$lenderB = Read-Host "Lender B Sepolia address"

$quote = npm.cmd run --silent quote -- --parent $parent | ConvertFrom-Json
$quote
npm.cmd run mint-test-token -- --amount $quote.total --broadcast
npm.cmd run register -- --parent $parent --broadcast
npm.cmd run create -- --parent $parent --label alpha --account $lenderA --records alpha.json --broadcast
npm.cmd run create -- --parent $parent --label beta --account $lenderB --records beta.json --broadcast
npm.cmd run discover -- --parent $parent
npm.cmd run prove-isolation -- --name "alpha.$parent" --victim "beta.$parent" --account $lenderA
```

The registration command waits for the on-chain commitment age and re-quotes before approval/reveal. Mint additional mock tokens if a later quote increases. `prove-isolation` is an `eth_call` simulation; the automated fork test separately mines the reverting transaction.

To publish a new announcement or other terms, edit `alpha.json`, privately replace the key in this package's `.env` with **lender A's** key, then run:

```powershell
npm.cmd run set -- --name "alpha.$parent" --records alpha.json --broadcast
npm.cmd run discover -- --parent $parent
```

`set` replaces the supplied terms/address records and clears supported endpoint keys omitted from the JSON. Repeat with lender B's key and `beta.json` for Beta. The directory owner cannot use this command to edit a lender's resolver because it was given no resolver edit role; it can govern registry pointers.

## Unverified and next steps

- No real Sepolia registration, real lender key, or public-network write was tested. The real commands above remain user actions.
- Real Hedera account existence, contract deployment/behavior, endpoint availability, and collateral/loan execution are outside this ENS package and are not attested by an ENS record.
- This is a deployment-pinned Sepolia integration. Future contract upgrades, a different factory, provider event limits, and large-scale latency require re-verification.
- The caller must agree with lenders on rate period and repayment interpretation. This package preserves the quoted basis points and lender-defined repayment text without adding financial semantics.
- Automatic approval review rejected deletion of `.research/` and `.npm-cache/` with `blocked by policy`, including a separately verified literal-path deletion. Both scratch directories remain inside this package and are excluded by `.gitignore`. Anvil PID **31996** from the final passing run was separately confirmed stopped.
