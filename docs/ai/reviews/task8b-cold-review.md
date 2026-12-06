# Task 8b cold review

Brief: [Task 8b](../prompts/task8b-cold-review.md). A fresh independent read-only
context inspected the implementation against `4179dfb`. It wrote no source,
ran no tests or paid calls, and inspected no actual private configuration or
journals. The final reviewer independently checked the exact 25 source paths
and every raw SHA-256 digest.

**Final static verdict: APPROVE.** Manifest SHA-256:
`97c2255449a511b5e9b530e7d1139ef1344c07b3dff376d88f3ac2ae2b46015d`.

## Findings and corrections

- The live reader now validates Beta's exact name, raw numeric account, EVM
  address and market against the prepared account and a fresh Mirror identity.
  The shared public/signed directory preserves other genuine offers. The
  signing lender's own name is checked before hold/request effects and fill.
- Real viem missing-header errors receive bounded fresh-head retries. Fatal
  provider failures propagate before a changed/null canonical header can mask
  them. Tests distinguish deterministic orphaned contract reverts from unrelated
  RPC failures and HTTP 401, 403, 429 and 503, including revert-shaped bodies.
- The production lender-terms guard uses the TypeScript project's source
  inventory and detects named and namespace reads, including hooks, utilities
  and contracts. Its allowlist contains only the setup, fake market and ENS
  record-feeding adapter.
- An HCS evidence projection exception previously discarded independently
  confirmed financial rows when the exception report called the same projector.
  The report now retains those rows and a fixed safe diagnostic. Strict HCS
  checks stop further sends; no raw exception or private body is exposed.
- Terminal and scenario completion previously preceded the final independent
  receipt check. Verification now runs under the final audit-flush/scenario
  lock before either marker. A missing original hold proof or physical HCS
  evidence keeps the CLI fence. Incomplete retries send nothing twice, and
  historical completed replay does not reopen a later scenario.
- Completed replay now reconciles existing physical HCS attempts with scoped
  lookups. A late original and its replacement retain separate IDs, statuses
  and message links. Reconciliation makes no new IDs/submissions and does not
  touch another run's pending entries. A known physical acknowledgement remains
  usable when a subsequent provider read loses visibility.

The reviewer also checked the preparation lease, exact financial intents,
canonical historical loan/inflow/repayment data, gas shortfalls, old journal
fence and safe evidence output. The original freeze was `19eb1181...6f69`;
`5671ecb6...4e8` incorporated the behavioral corrections. Root's first strict
lint gate then caught six formatting warnings in three tests. Their final
bytes exactly match the repository Prettier output independently computed by
the reviewer from the approved originals; the other 22 files are unchanged.

Root's interrupted earlier web run ended during the machine reboot and has no
final counts, so it is not a pass. Full final-byte gates and funded execution
are separate evidence, recorded in [the report](../report.md). Static approval
does not prove a real loan or HCS delivery.

## Frozen source identities

| Path | SHA-256 |
| --- | --- |
| packages/ens/src/index.ts | 25d0a87808b08282763e550668069aa290406b2e49ac360c982396f7d9314b89 |
| packages/ens/test/discovery.test.ts | a1fe5e96ee4e3ae129a8d896f51ed33c06e8de5c2a9f5b9a477f95edf2c3b2a5 |
| packages/ens/test/fork.test.ts | 62c52339980288f0dfc3993b135d004c990c8dace1d59ef5ca85102c6e4d0580 |
| packages/nextjs/package.json | 33c02e2d783be5de30002defb841ef5b1c1cc7a58da9c7c523888039c44dd747 |
| packages/nextjs/scripts/slice.ts | 4c250169d7b10d9dc99e3edbcee4a621a0a69fbcbbd7843ffbce83e3f6c338e8 |
| packages/nextjs/services/overnight/audit.test.ts | 9cb7fd31b8df9d3e0ad4103568c8ad0c3140ea5008b8625bbcfc13472414681f |
| packages/nextjs/services/overnight/audit.ts | 5b5b671f3025466dc66f24bb2f8345e81a2e14a8de3f5f1e14d206b650787ab3 |
| packages/nextjs/services/overnight/discovery-reasons.ts | ffd469fa1eb66e00b4e6d06c64c80f525948758edcc6a5a9864f807b320b9006 |
| packages/nextjs/services/overnight/fakeMarket.ts | 2a4d218bff7d238a0462f5a7804514385872a19a7a03607edbade839c620ca8e |
| packages/nextjs/services/overnight/guard.test.ts | eb4b2e75abce485c1b5d1dca775e020145c43a5da251710bdf40c7f1439066bc |
| packages/nextjs/services/overnight/ledger.ts | 4295ff2df645e5837dad01a4897c4b5e6f0c1b4e1db9b01cc16244682705da51 |
| packages/nextjs/services/overnight/lender.ts | 5b859529c232bea93e132751603ce7abc1195448da947cbb205b0396a4051fd2 |
| packages/nextjs/services/overnight/market.test.ts | 24c6c2fc8236f24474cd501af39b0136d0836d21dc4a00d123028e10770d6969 |
| packages/nextjs/services/overnight/market.ts | 98ef0aed716db690f9d4ab7cd373a6faaf29f4563966a22e8203d777e8cc2fff |
| packages/nextjs/services/overnight/offers.test.ts | aff61d69e00d4689750ccfc8f4ee31f22e286da696860ccf1760f40a1861b209 |
| packages/nextjs/services/overnight/offers.ts | 4be215b9891b11e1ebb70f65e84efc042d0564ae4157dee234cab0c55e75260c |
| packages/nextjs/services/overnight/operator.ts | 83353890f89993f7f581c892166ee3c011295b058f3d77dff113f89672bdfc14 |
| packages/nextjs/services/overnight/public-runtime.ts | 310bd6e4e99aa68f4b4ad7079f8a7bca16c3fd60486c715f7b3a2b7982e7a40b |
| packages/nextjs/services/overnight/run-state.ts | ca8f0ec3909ef5e9ac97231a2b888e1432c5e002c7e5f5df900bfc5d5c20cf60 |
| packages/nextjs/services/overnight/run.ts | 8a388affa48b55bb473fe03b1e8c8955b4cb47c81c8fd8be254c9053c9414669 |
| packages/nextjs/services/overnight/scenario.test.ts | 47486d8195d0b285d468d785447fa2ce90eacaddb8f599b261001b4a49718dd5 |
| packages/nextjs/services/overnight/scenario.ts | dbd002b04fd0f425cf9fdc06ec5b4ccea07236102619ff022e26f9707450f770 |
| packages/nextjs/services/overnight/slice.test.ts | 3cb52d36b2189777be95680fa2528ec60e7977baf343d44cff44a98e882a78a4 |
| packages/nextjs/services/overnight/slice.ts | 36b7f5bb6505cf027b20730288af268d90b2d01c907ccd25d858351118a5840b |
| packages/nextjs/services/overnight/store.ts | d65d93a21f3233125af22d537c17c7396a4e3f5555f318ab51002c1e1ff16865 |
