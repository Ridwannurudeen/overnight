# ENS lender directory review

The original review covered the public discovery interface and the registration CLI at `e883e53`. Its brief is in [the review prompt](../prompts/06-ens-review.md).

| Finding | Change | Regression evidence |
| --- | --- | --- |
| A lender could publish unbounded financial integers, text, and endpoints. | Discovery limits the raw Universal Resolver response to 16,384 bytes before ABI decoding. Field limits apply to both incoming and outgoing records. | Tests cover exact limits, multibyte text one byte over the limit, every endpoint and numeric field, and isolation of a lender with an oversized reply. |
| A block number could refer to different blocks during a chain reorganization. | Discovery retains the latest block hash and rechecks it after scanning. A mismatch or vanished block restarts the whole scan, up to three attempts. | Fork RPC fixtures change the observed hash once and on three consecutive scans. |
| The string decoder accepted malformed UTF-8. | Each text result is decoded as ABI bytes, then passed to a fatal UTF-8 decoder. | A fork response fixture supplies a single invalid notice byte. The other lender remains available. |
| A stopped registration lost the commitment secret and proxy identities. | A private checkpoint persists both salts, predicted addresses, commitment, secret, and transaction hashes. Pending transactions have a durable signed payload before broadcast. Registration reconciles the transaction hash and chain state at restart. | The fork exercises a lost first-broadcast response, process termination during the commitment wait, recovery with the same proxies, and replay after completion. |

The six application record keys share the exported `recordPrefix`. The additional required key, `xyz.gudman.overnight.threshold-bps`, accepts integers from 1 to 10,000 inclusive. Missing thresholds reject older, incomplete lender records.

The private journal binds the name, Sepolia chain, owner, proxy predictions and commitment. Registration computes the same commitment hash locally as the registrar. The contract exposes `commitmentAt` and consumes a commitment only during its registration window. Its price query requires an available name, so a completed registration is verified against the registry and receipt before requesting another quote. [Pinned registrar implementation](https://github.com/ensdomains/contracts-v2/blob/07e55a056f5b6a9c90119f501bdd05714e67dddd/contracts/src/registrar/ETHRegistrar.sol)

The block-hash check still depends on a consistent RPC backend. All signing and transaction evidence in the regression suite belongs to a disposable local Anvil fork.

The ENS typecheck passed. All 24 tests passed, including 17 fork scenarios on Sepolia block 12,274,337. The fork mined 46 local transactions. Replaying the completed parent registration left its transaction count unchanged.

## Follow-up review

The [follow-up brief](../prompts/task2-cold-review.md) covered transport, durable storage and recovery. Synthetic Windows files reproduced both a permissive inherited DACL and acceptance of a checkpoint shared with another reader. Windows now creates the temporary file with an owner-only DACL and checks the open handle before reading or writing its contents. Publication uses a flushed file and a write-through rename. POSIX also synchronizes the parent directory. The permission and publication tests run against synthetic files on Windows and Linux.

The ENS client now explicitly disables CCIP Read, including for custom directories whose owners can replace a resolver. The fork injects an offchain-only response and checks that other lenders still resolve and all HTTP activity stays at the configured loopback RPC.

An interrupted reveal can become stale before its checkpointed transaction reaches the network. Recovery now rechecks the name and simulates a missing transaction before any rebroadcast. The expiry regression confirms the obsolete hash never appears on the fork. A completed checkpoint also requires a successful transaction from the owner to the registrar with zero value and the exact reveal calldata. A synthetic checkpoint containing a successful proxy-deployment hash is rejected.

The final Windows run passed all 31 tests at fork block 12,274,417, with 53 local transactions across 20 fork scenarios. All four Linux private-file tests passed, including a simulated filesystem that ignored the requested creation mode. An in-memory mutation enabling the default CCIP behavior produced one attempted gateway fetch, intercepted before network I/O. A second regression caught a pending intent that remained visible after interruption but had not been durably republished. Recovery now completes that publication before its first send. Physical power loss and real Sepolia writes remain untested.
