#!/usr/bin/env bash
# Prepares the Overnight live run worker on the VPS, everything except secrets and journals:
#   - creates the overnight-worker system user and its private 0700 state directory;
#   - writes an empty worker.env template once, root-owned, mode 0600;
#   - installs the systemd unit from docs/deploy-live-worker.service.example, never enabling or starting it;
#   - prints the steps only the owner may do.
# It never reads worker.env, never touches a journal and never starts a service. Running it again keeps
# the user, the directory, the environment file and its values, and reinstalls the unit only if it changed.
#
#   sudo bash /opt/overnight/current/packages/nextjs/scripts/live-worker-install.sh
set -euo pipefail

CODE=/opt/overnight/current
APP="$CODE/packages/nextjs"
STATE=/var/lib/overnight-worker
ENV_FILE="$STATE/worker.env"
WORKER=overnight-worker
WEB=overnight
UNIT=/etc/systemd/system/overnight-live-worker.service
EXAMPLE="$(cd "$(dirname "$0")/../../.." && pwd)/docs/deploy-live-worker.service.example"

fail() {
  echo "$1" >&2
  exit 1
}
[ "$(id -u)" -eq 0 ] || fail "Run this as root."
[ -f "$APP/scripts/live-worker.ts" ] || fail "$CODE is not an Overnight release with the live worker."
[ -f "$EXAMPLE" ] || fail "The unit example is missing: $EXAMPLE"
id -u "$WEB" >/dev/null 2>&1 || fail "The web service user $WEB does not exist. Install the web service first."

if [ -f "$APP/node_modules/tsx/dist/loader.mjs" ]; then
  TSX="$APP/node_modules/tsx"
elif [ -f "$CODE/node_modules/tsx/dist/loader.mjs" ]; then
  TSX="$CODE/node_modules/tsx"
else
  fail "tsx is not installed in the release. Build the release with its development dependencies."
fi

if ! id -u "$WORKER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$STATE" --no-create-home \
    --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$WORKER"
  echo "Created the system user $WORKER."
fi
[ "$(id -u "$WORKER")" != "$(id -u "$WEB")" ] || fail "The worker and the web service must be different users."
if id -nG "$WEB" | tr ' ' '\n' | grep -qx "$WORKER"; then
  fail "The web user $WEB is in the $WORKER group. Remove it before installing the worker."
fi

install -d -o "$WORKER" -g "$WORKER" -m 0700 "$STATE" "$STATE/packages" "$STATE/packages/foundry" \
  "$STATE/packages/foundry/out"

if [ ! -e "$ENV_FILE" ]; then
  (
    umask 077
    cat >"$ENV_FILE" <<'EOF'
# Overnight live run worker. Root-owned, mode 0600, read only by systemd.
# The owner fills these in himself. Never paste them into a chat, a ticket or a log.
OVERNIGHT_TESTNET_GO=
OVERNIGHT_LIVE_WORKER_TOKEN=
HEDERA_OPERATOR_ID=
HEDERA_OPERATOR_KEY=
# Optional: only an uncached lender notice needs the model key.
ANTHROPIC_API_KEY=
EOF
  )
  echo "Wrote the empty template $ENV_FILE."
else
  echo "Kept the existing $ENV_FILE and its values."
fi
chown root:root "$ENV_FILE"
chmod 0600 "$ENV_FILE"

RENDERED="$(mktemp)"
trap 'rm -f "$RENDERED"' EXIT
sed "s#/opt/overnight/current/packages/nextjs/node_modules/tsx/#$TSX/#" "$EXAMPLE" >"$RENDERED"
if [ -f "$UNIT" ] && cmp -s "$RENDERED" "$UNIT"; then
  echo "$UNIT is already current."
else
  install -m 0644 -o root -g root "$RENDERED" "$UNIT"
  systemctl daemon-reload
  echo "Installed $UNIT. It is not enabled and not started."
  if systemctl is-active --quiet overnight-live-worker; then
    echo "The worker is running the previous unit. Restart it yourself when it is idle to apply the change."
  fi
fi

if ! runuser -u "$WORKER" -g "$WORKER" -G "$WEB" -- test -r "$APP/scripts/live-worker.ts"; then
  echo "Warning: $WORKER cannot read $APP even with the $WEB group. Grant that group read access first." >&2
fi
if runuser -u "$WEB" -- test -x "$STATE"; then
  fail "The web user $WEB can enter $STATE. Fix its permissions before moving any journal."
fi

cat <<EOF

Done. Nothing was enabled or started. The remaining steps are the owner's alone:

1. Finish the local Task 10 and Task 11 runs first, then stop all signing on the old computer.
   Two machines must never write the same journals.
2. Move the signing set into $STATE, owned by $WORKER, mode 0600:
     .overnight.json .desk.json .overnight-run.json .overnight-audit.json .overnight-notices.json
     .overnight-gate.json .overnight-trap.json and every .register-*.json
   for example: install -o $WORKER -g $WORKER -m 0600 <file> $STATE/
   Copy the verified artifacts to $STATE/packages/foundry/out/BillPriceFeed.sol/BillPriceFeed.json
   and $STATE/packages/foundry/out/OvernightRepo.sol/OvernightRepo.json the same way.
3. Edit $ENV_FILE: OVERNIGHT_TESTNET_GO=yes, HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY and
   OVERNIGHT_LIVE_WORKER_TOKEN (32 or more random characters, for example from: openssl rand -hex 32).
4. Put the same OVERNIGHT_LIVE_WORKER_TOKEN and a different OVERNIGHT_LIVE_CHALLENGE_SECRET in
   /etc/overnight/web.env, add the nginx worker-route rule from docs/deploy.md, run nginx -t,
   reload nginx and restart overnight.
5. systemctl enable --now overnight-live-worker
6. Check: systemctl status overnight-live-worker
          journalctl -u overnight-live-worker -n 50
          curl --fail https://overnight.gudman.xyz/api/live/status   (worker should read "online")

To pause: touch $STATE/STOP (it exits after the current run), or switch the lane off for visitors
with: touch /opt/overnight/state/.overnight-live-off
EOF
