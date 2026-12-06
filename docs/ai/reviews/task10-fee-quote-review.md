# Task 10 fee quote recovery review

An independent read-only context reviewed the seven-file patch against
`3d39663857f59423c6eb68eab98f877f78eac102` and approved its final source set:
`f5074dfefe73312cf375a0a7fd0677d4c99b14f81435fa25035345e3f1389104`.
The digest covers sorted relative paths, each represented by its lowercase
SHA-256, two spaces, path and newline.

## Brief

Trace the exact unsigned transaction quote through participant funding,
fresh simulation, final signer checks and relay submission. Check nested
operator funding separately. Retain the pending nonce lookup under the
transaction lock and reconciliation of every previously signed hash.

The measured live refusal was an underfunded second gas estimate. A read-only
probe stopped before signing: prepared repayment cost was
681263680000000000 wei against 677859680000000000 wei confirmed HBAR. The
repayment simulation passed. The patch passes one gas limit and gas price
through the existing transaction path, keeping its 125 percent estimate
margin and final confirmed balance check. Unsigned retries obtain a new quote.

## Findings and resolution

The first review found a serious fixture error. A synthetic store had no
bound path and no injected ledger, so signing checkpoints could select the
real default store writer despite a no-op persistence callback. The corrected
fixture installs its ledger before either transaction. The reviewer verified
that both checkpoints now use in-memory persistence.

The reviewer also found that the wallet's separate client queried chain ID
in the drift regression. Both new tests now supply that reply locally and
reject all other fetch calls. The signed transaction test verifies the gas
limit, gas price and nonce, then proves a fresh simulation refusal prevents
another signature or send.

The real journal's metadata confirmed an overwrite during the earlier test.
All live operations were suspended and the full test process stopped. The
owner was asked to restore only the market journal through OneDrive version
history. Other journals were retained. Source approval does not authorize
live recovery before that restoration and independent verification.

## Result

The independent reviewer found no remaining source blocker. Root's final
test and build results are recorded in the report. Restoration remains a
separate operational gate; no successful live trap is claimed here.
