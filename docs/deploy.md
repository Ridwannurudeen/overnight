# Overnight hosting

The public demo is [overnight.gudman.xyz](https://overnight.gudman.xyz/). It runs
one Next production process on the owner's VPS. The signing CLI stays on the
operator's computer. The server holds public projections and the owner-installed
announcement model key. It has no transaction signing keys or administrator token.

## Release and build

The initial release is `383c11e`, installed at `/opt/overnight/releases/383c11e`.
`/opt/overnight/current` selects the active release. Node 24.21.0, Next 15.5.29,
sharp 0.35.5 and libvips 8.18.7 were verified on Linux x64. Production compilation,
typechecking, lint, eight static pages and traces passed. A native PNG pixel
round trip passed. The latest full local run recorded in the [build report](ai/report.md)
passed all 345 serialized web tests.

Build a new release without credentials or private journals present:

```sh
node .yarn/releases/yarn-3.2.3.cjs install --immutable --mode=skip-build
npm --prefix packages/ens ci --include=dev --ignore-scripts
node .yarn/releases/yarn-3.2.3.cjs next:build
```

Keep the workspace, installed dependencies, public assets, `.next` and sibling ENS
package together. Skip lifecycle builds: the Foundry workspace otherwise copies
an environment template. Do not run `yarn rebuild`. The read-only service uses
committed ABIs and needs no Foundry artifacts. The local signing CLI still needs
the verified Solidity 0.8.35 deployment artifacts and its original recovery
journals. Never recreate setup to replace missing evidence.

Secret-scan the exact public release before transfer. Initial release scanning
passed with two exact fingerprint exceptions: the public ENS payment-token
address and a non-secret assignment inside the official Yarn binary. The Yarn
payload matched the official release after line-ending normalization. This
release scan does not replace the whole-history scan required before GitHub push.

## Public state

The process working directory is `/opt/overnight/state`, owned by `overnight`,
mode `0700`. Each state file is a regular file owned by that user, mode `0600`.
Do not symlink individual files: protected persistence uses atomic sibling rename.

| File | Public projection |
| --- | --- |
| `.overnight.json` | Market, feed, parent, topic, public role identities and verified loan references; no account keys |
| `.desk.json` | Operator address and public bill, cash and feed entities |
| `.overnight-run.json` | Version 3 cash-plan envelope, original scenario and confirmed payable/inflow evidence; no active jobs or requests |
| `.overnight-audit.json` | Version 1 topic identifier only; the service reads physical messages from Mirror |
| `.overnight-notices.json` | Validated version 2 assessment cache with original deadlines |

Generate projections through the application's guarded readers from reconciled
local state. Validate each loan reference against its original opening and the
chain, and validate the scenario cash plan and HCS topic. Never transfer the full
market journal, gate, trap or ENS registration journals. They contain signing or
writer recovery state and remain local.

Refresh the five public files as one coherent set: stop only `overnight`, install
the verified set with protected permissions, then start it and verify live data.
Preserve `.overnight-preview-quota.json` across refreshes, restarts and rollback.
Never reset quota to restore preview access. The initial recovered projection
shows the original failed trap honestly: loans 3 and 2 remain open and matured
until the corresponding confirmed recovery and fresh run are published.

## Service

`/etc/systemd/system/overnight.service` uses this configuration:

```ini
[Unit]
Description=Overnight dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=overnight
Group=overnight
WorkingDirectory=/opt/overnight/state
EnvironmentFile=/etc/overnight/web.env
UnsetEnvironment=HEDERA_OPERATOR_ID HEDERA_OPERATOR_KEY DEMO_ADMIN_TOKEN SEPOLIA_PRIVATE_KEY
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ExecStart=/usr/bin/env NODE_ENV=production OVERNIGHT_TESTNET_GO=no OVERNIGHT_TRUST_PROXY=yes SEPOLIA_RPC_URL=https://rpc.sepolia.ethpandaops.io /usr/bin/node /opt/overnight/current/packages/nextjs/node_modules/next/dist/bin/next start /opt/overnight/current/packages/nextjs --hostname 127.0.0.1 --port 3076
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

The owner installs the model key privately in `/etc/overnight/web.env`, root-owned
mode `0600`. Never print it or place credentials in the unit. Systemd requires
the file. Final command arguments force signing off even if inherited settings
differ. Code is root-owned with group read access; only `.next/cache` and the
state directory are writable by `overnight`.

The default Sepolia provider returned RPC code `-32001`, resource not found,
during live preview verification. The explicit ethPandaOps testnet endpoint
passed the same directory and observation reads. Check provider errors before
changing a policy or hiding missing data.

## HTTPS

Only `/etc/nginx/sites-available/overnight` and its enabled symlink belong to this
deployment. DNS points the selected hostname to the owner's VPS. HTTP serves
`/.well-known/acme-challenge/` from `/var/www/letsencrypt` and redirects other
requests to HTTPS. TLS uses wildcard IPv4/IPv6 listeners with the exact hostname,
the certificate under `/etc/letsencrypt/live/overnight.gudman.xyz`, and proxies
to `127.0.0.1:3076`.

The proxy overwrites `Host` with `overnight.gudman.xyz`, `X-Forwarded-Proto` with
`https`, and both client-address headers with the direct peer address. It allows
32 KB request bodies and a 120-second upstream read timeout. Never trust a
client-supplied forwarding header. The app port is loopback-only.

Use `certbot certonly --webroot`, never `certbot --nginx`. The latter has broken
SNI on this shared server. The initial certificate was issued using the existing
ACME account, with no new terms accepted, and expires 6 March 2027. Challenge
retrieval and `nginx -t` passed before reload. Existing unrelated nginx warnings
were preserved; other vhosts and services were not edited.

## Verification and rollback

Verify HTTPS and the state API, not just the service's active flag:

```sh
systemctl is-active overnight
curl --fail https://overnight.gudman.xyz/ > /dev/null
curl --fail https://overnight.gudman.xyz/api/overnight/state
```

Require no directory issues, the three real ENS names, current canonical loan
references and readable HCS records. On first release, these checks passed for
agent loan 3, bot loan 2 and topic `0.0.11754099`. A real model preview returned
`assessed`; its cache repeat returned 200 without increasing the daily count.
Quota persisted across a service restart. Same-origin operator POST without an
administrator token returned 503; a cross-origin POST returned 403. Desktop and
375-pixel phone checks passed without horizontal overflow. Refresh these checks
after every release or state refresh. A matured loan refusal is a real result,
not a successful new trap run.

Before replacing code, preserve the previous root-owned `current` target and
project unit/vhost. Stop only `overnight`, switch `current` back to the verified
previous release, restore only this project's configuration when needed, run
`nginx -t`, reload nginx and start the app. Recheck state schema compatibility
before any state rollback, and preserve preview quota and all newer confirmed
transaction evidence. Never roll the signing journals backward.

The initial deployment has no earlier application release. Its tested fallback
is the saved HTTP-only Overnight vhost and a stopped app; this leaves other
services running. A service stop/start was verified during provider correction.
Do not claim a prior-release rollback rehearsal until a second release exists.

## Local signing recovery holds

A native HCS transaction ID is saved before submission. If a process stops
between those steps and the ID expires without an observed receipt, strict
physical readback can keep that run and its failed-run closure on hold even
after a replacement succeeds. Preserve the original ID and every journal.
A404 alone does not establish whether a transaction was submitted or failed.
Keep signing stopped until the original attempt has an independently
authenticated disposition. Do not clear the attempt, invent a receipt or roll
back state to bypass the hold. This is a recovery limit, not a claim that every
interruption is automatically recoverable.
