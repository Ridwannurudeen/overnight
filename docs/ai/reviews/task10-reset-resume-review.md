# Task10 reset resume cold review

Approved the exact frozen four-file source:

| File | SHA256 |
| --- | --- |
| slice.ts | 590d54598b6da95b4157b7fe697f2cadfd50eb3413fe6f7b64f9f48989d242fe |
| market.test.ts | f07d01a5f99f639159d4d3bf96532c6aeb9341c362dcd71857b57987f061574f |
| trap.ts | 4c2d2815b83075d885f22febbac66debfea9d2467d79d117d48b3b8a7aed543f |
| trap.test.ts | 1593cb2d64856431920a6bbe121c1fa6e578f4220dd7f92f70accea274cdfa0d |

The historical gate accepts only a matching retained closure and archived failed
predecessor. The preparing path verifies the current reservation and predecessor
before reset; a changed digest, mismatched reservation or missing predecessor
blocks it. Both same-UUID and no-selector routing reach that guard.

The regressions use the existing real market and HCS fixtures. They exercise
interrupted reservation replay, six invalid archive/control joins, and the
preparing guard with invalid IDs, phase, digest and predecessor. They assert no
extra financial sends or HCS deliveries. Root observed the regression failures
before their repairs, then focused passes and the full341-test serialized suite,
zero failures or skips, plus types, strict lint and production build.

The reviewer inspected source only and performed no live operation. The initial
unused-UUID admission's empty Sepolia result was a separate observed issue,
not evidence that this restart defect caused that particular exit.
