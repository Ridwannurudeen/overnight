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
round trip passed. The same source passed all 341 serialized web tests locally.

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

## Live run lane

Visitors can ask for one real run from the "Run it live" section. The public web
process only queues the request. A separate worker process on the same VPS, under
its own user, claims it over loopback, runs the existing guarded slice with its
own keys and journals, and reports public evidence back. The web process still
holds no signing key. Every run goes through the slice's own receipt, Mirror and
HCS verification, and the worker checks the final position (zero principal, no
held bills, 11 free bills) before the lane accepts the next request.

A completed slice cannot admit a fresh successor slice from the current journals.
The saved slice intent is never cleared after repayment, a successor needs the
agent's cash reset to its starting balance, and the admission fences refuse a
completed prior slice. Repeating therefore needs a reviewed successor-slice path in `slice.ts`,
not a contract change or redeploy. Until that exists, each request re-verifies the
latest real run on chain and says so; it sends no transaction. The worker serves
fresh runs without any change on its side once the slice admits them.

| Route | Who | Purpose |
| --- | --- | --- |
| `GET /api/live/challenge` | Browser | Signed proof-of-work challenge, two-minute expiry |
| `POST /api/live/request` | Browser, same origin | Queue one slice request with a solved challenge |
| `GET /api/live/status` | Anyone | Lane, worker, current request, latest verified run |
| `POST /api/live/worker/claim`, `progress`, `finish` | Worker, loopback only | Claim the request, report steps and evidence |

Abuse controls: an HMAC-signed proof of work (14 leading zero bits by default) that
works once; one pending or running request at a time; four requests per client per
hour, keyed by an HMAC of the address and kept in memory only; 12 requests per UTC
day; a five-minute cooldown after each run; pending requests expire after 15 minutes
and silent runs fail after 20; 32 KB bodies, strict schemas and no free-form input.

### Web settings

Add these to `/etc/overnight/web.env`, then restart `overnight`:

| Name | Value |
| --- | --- |
| `OVERNIGHT_LIVE_WORKER_TOKEN` | 32 or more random characters, identical in the worker. Without it the worker routes return 503. |
| `OVERNIGHT_LIVE_CHALLENGE_SECRET` | 32 or more different random characters. Without it each restart invalidates outstanding challenges. |
| `OVERNIGHT_LIVE_POW_BITS` | Optional, 8 to 24, default 14. Keep it at 18 or below so phones finish within the challenge's two minutes. |
| `OVERNIGHT_LIVE_LANE` | Optional. `off` closes the lane. |

To close the lane without a restart, create `/opt/overnight/state/.overnight-live-off`;
delete it to reopen. Visitors then see the lane closed and the latest verified run.

The lane keeps `.overnight-live.json` in `/opt/overnight/state`, mode `0600`: the
current request, the latest verified run's public evidence, the daily count and
spent challenge identifiers. It holds no client address. Preserve it like
`.overnight-preview-quota.json` across refreshes, restarts and rollback, and never
reset it to restore runs.

The worker routes must never be reachable through the public vhost. Add this to
the HTTPS server block of `/etc/nginx/sites-available/overnight`, then run
`nginx -t` and reload nginx:

```nginx
location ^~ /api/live/worker/ {
    return 404;
}
```

The app also answers 404 to a worker route that carries `X-Real-IP`, `Forwarded`,
a non-loopback `X-Forwarded-For` or a non-loopback `Host`, and 401 without the exact
bearer token. Next adds `X-Forwarded-For` with the socket address itself, so a
loopback value there is accepted. The nginx rule is the control that keeps these
routes off the internet; the header and token checks are defense in depth.

### Worker

`packages/nextjs/scripts/live-worker-install.sh` does everything except secrets and
journals. It creates the `overnight-worker` system user and `/var/lib/overnight-worker`
(owner `overnight-worker`, mode `0700`, not enterable by `overnight`), writes an empty
`worker.env` template (root-owned, mode `0600`) once, and installs
`docs/deploy-live-worker.service.example` as `overnight-live-worker.service` without
enabling or starting it. It never reads `worker.env`, keeps existing values and is
safe to run again:

```sh
sudo bash /opt/overnight/current/packages/nextjs/scripts/live-worker-install.sh
```

The unit runs as `overnight-worker` with `NoNewPrivileges`, `ProtectSystem=strict`,
write access only to its state directory, a private `/tmp` and no listening port.
It reads the release through the `overnight` group, which cannot enter
`/opt/overnight/state`.

`worker.env` takes these names; the unit itself sets `NODE_ENV`, `TSX_TSCONFIG_PATH`
and `SEPOLIA_RPC_URL`, none of them secret:

| Name | Value |
| --- | --- |
| `OVERNIGHT_TESTNET_GO` | `yes`, the owner's one-time signing approval |
| `OVERNIGHT_LIVE_WORKER_TOKEN` | The same token as the web app |
| `HEDERA_OPERATOR_ID` | The Portal operator account |
| `HEDERA_OPERATOR_KEY` | Its key |
| `ANTHROPIC_API_KEY` | Optional; only an uncached lender notice needs it |
| `OVERNIGHT_LIVE_LANE` | Optional; `off` keeps the worker from starting |

The state directory needs the signing set, moved together: `.overnight.json`,
`.desk.json`, `.overnight-run.json`, `.overnight-audit.json`,
`.overnight-notices.json`, `.overnight-gate.json`, `.overnight-trap.json` and every
`.register-*.json`, each owned by `overnight-worker` with mode `0600`. It also needs
the verified artifacts `packages/foundry/out/BillPriceFeed.sol/BillPriceFeed.json`
and `packages/foundry/out/OvernightRepo.sol/OvernightRepo.json`; the worker checks
their bytecode pins at start. The worker adds `.overnight-live-worker.json` (its
daily count and served runs), `.overnight-live-worker.lock` and, when the owner
creates it, `STOP`. These are the full signing journals, not the public projections,
and they never go into `/opt/overnight/state`.

Moving the keys and journals to the VPS is done by the owner himself, never by an
assistant, and only after the local Task 10 and Task 11 runs are finished. Stop all
signing on the operator's computer first: two machines must never write the same
journals. This is the one exception to the rule under Public state: the signing
journals leave the operator's computer only for the worker's state directory, and
from then on the worker is the only signer.

Approval is one-time. After the files and `worker.env` are in place, the owner runs
`systemctl enable --now overnight-live-worker`; no run needs a command or a
confirmation after that. At start the worker refuses (exit 3, not restarted)
without `OVERNIGHT_TESTNET_GO=yes` and `--broadcast`, with a short token, missing
operator settings, journals or artifacts, while another worker holds the lock, or
while the journals have unfinished work. It halts (exit 4, not restarted) when a run
stops part-way or ends in an unexpected position, so the owner can resume it with
the CLI. A crash restarts it after 30 seconds, and the start checks run again.

Each run first checks the operator and agent balances through the slice's own
balance reads. The unit's floors are 25 HBAR for the operator and 5 HBAR for the
agent: the recorded slice charged 5.08 HBAR in total, about 2.9 HBAR of it to the
agent and about 2.0 HBAR to Beta. Below a floor, when a balance read fails, or
after `--daily-max` runs (12 per UTC day), the request is answered from the latest
verified run.

To pause, create `/var/lib/overnight-worker/STOP`: the worker exits before its next
claim and never interrupts a run. `systemctl stop overnight-live-worker` also lets
the current run finish, for up to ten minutes. To resume, delete `STOP` and start
the unit. The worker runs `/opt/overnight/current`, so restart it, when idle, after
switching releases. Never roll its journals backward. It does not refresh the public
projections; refresh those as before.

After enabling it, check `systemctl status overnight-live-worker`, its journal and
`https://overnight.gudman.xyz/api/live/status`, which should report the worker
online within a few seconds.
