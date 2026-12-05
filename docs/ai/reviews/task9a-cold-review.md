# Task 9a independent cold review

Brief: [Task 9a](../prompts/task9a-cold-review.md). A separate read-only reviewer
inspected the diff against `349ca1019382f35dc69d128b5ece2d44819cffe6` and installed
viem 2.58.10 source. It wrote no implementation, ran no tests or network calls,
and did not read private configuration or actual journals.

**Final static verdict: APPROVE.** No open material finding. The reviewer
independently matched all nine full SHA-256 identities. The freeze manifest
SHA-256 is `972260ffc2ceaa6204ea5a035ec2e9ca253e3aafcd42fae2f292f703ca85a0a0`.

## Findings and corrections

- The initial separate ENS writer could accept forged preparation input and
  bypass the canonical lease. The supported entry is now a single admitted
  Next process calling the ENS implementation in-process. Completed Task 8a
  verification uses a cloned store and disabled write/send ports.
- A claimed terminal receipt could clear signed bytes before authenticating its
  transaction, and equal missing hashes could appear canonical. Confirmation
  now verifies the exact transaction, saved nonce, receipt, mined block identity
  and final canonical height/hash. Unknown or contradictory evidence preserves
  recovery data. Regressions reproduced the missing-hash failures before fixing.
- Fee-spent parent replay and ambiguous legacy reveal history could lead to
  repeat minting. Reconciliation precedes fresh deficit calculation; only a
  currently needed deficit is minted. Generic unfunded failures retain their
  earlier no-checkpoint behavior. Missing history stops before repeat funding.
- Child recovery now binds both outgoing calls, original expiry, salt, predicted
  resolver and receipt anchors before effects. Changed notice, numeric account,
  market, original expiry, nonce or block evidence cannot authorize another send.
- Historical reveal proof and present parent ownership, pointers and generation
  are checked separately. Beta creation proves every raw text/address record,
  including the literal floor 9900 and exact lender permissions. Fixed-directory
  removal or same-address re-registration fails; intentional generic recreation
  remains covered.
- The public result now includes all parent and child transaction phases with
  hashes, links and currently authenticated statuses. Replay starts unconfirmed
  until receipt verification; stale stored success cannot stand in for a current
  observation. Handled errors retain safe pending evidence without private bytes.

Root's first full fork caught a raw-floor fixture reading parameters before
excluding eth_chainId; the intended rejection had not been exercised. The
method guard now comes first. The same run hit the unchanged 300-second limit.
Measured diagnostics identified private-file and upstream-call costs. The
reviewer recommended removing duplicate fresh/known child journal writes while
retaining publication after admission immediately before any restored resend.
The parent recovery barrier is unchanged. Child send assertions check journal
existence on all four sends and inode replacement on the two restored attempts;
the latter condition avoids irrelevant POSIX inode reuse between fresh writes.
The next complete ENS run passed 50/50 in 247638.969 ms before that final test
condition refinement. The final-byte ENS run also passed 50/50 with no skips or cancellations in
253113.2529 ms; runtime evidence is recorded in the report.

The original 300-second fork deadline, diagnostics, generic recreation and
Task 8a recovery assertions remain. A hard process kill cannot print its final
report; durable replay retains the hashes. Static approval does not prove actual
model readings, public names or testnet transactions. Root runs the full serial
gates and records their outcomes and live links separately in [the report](../report.md).

## Frozen source identities

| Path | SHA-256 |
| --- | --- |
| `packages/ens/src/index.ts` | `1f82b651c8c92446d1ca56a1be7cb2ce18eb567090df6514cc39ab173ff970e2` |
| `packages/ens/src/registration.ts` | `f692d0e849cfa332e80094ce808472b6463e48978bab64a26f31bd3091dd8c31` |
| `packages/ens/src/directory.ts` | `94c8d6b309b9669158bf48c885617098bd09ab2d58e99cf19f0219ba52773408` |
| `packages/ens/test/directory.test.ts` | `35452fb5fefde0b6de80f718d032f8e60b3ab1a94a700b3e65827f6ef6445720` |
| `packages/ens/test/fork.test.ts` | `95e897146ff63f5a0582ab5709ef9d418c0ef3b52c7b207a95d98dfb1ad9feba` |
| `packages/nextjs/package.json` | `bfa01628c3043d51fa7abc03ebd753e39332a1c65a46d03268d5546a3097f3d7` |
| `packages/nextjs/scripts/register-directory.ts` | `d40920cd714f58c1277cf3d9930593c10db199a0b64f35126a82a59732e4f36e` |
| `packages/nextjs/services/overnight/prepare.ts` | `818b2231aea10c1e0f4fe79b4849105e036b805381b38de5b03a160600d6c10f` |
| `packages/nextjs/services/overnight/prepare.test.ts` | `e21fabd23f937300bdb8f945df730caf08caf58e1089fa9fafae65f5b4f49721` |
