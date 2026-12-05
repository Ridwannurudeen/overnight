#!/usr/bin/env bash
# Runs the offline steps of docs/GOAL-codex-overnight.md with Codex:
# build, gates, independent review, fix, gates, commit. A step that cannot go green stops the run.
# Usage: LOGS=<folder outside the repo> bash docs/ai/drive.sh <step> [<step> ...]
set -u
cd "$(dirname "$0")/../.." || exit 1
ROOT="$(pwd -W 2>/dev/null || pwd)"
LOGS="${LOGS:?set LOGS to a folder outside the repo}"
mkdir -p "$LOGS"
export PATH="$(pwd)/tools/bin:$HOME/.foundry/bin:$PATH"

COMMON="Read docs/GOAL-codex-overnight.md and obey its hard rules (section 3) and decision design (section 4). Yarn is tools/bin/yarn (tools/bin/yarn.cmd in PowerShell). Forge is in ~/.foundry/bin. Do not commit."

subject() {
  case "$1" in
    A1) echo "feat: decision policy and fixed-rule bot" ;;
    A2) echo "feat: typed assessment of lender announcements" ;;
    A3) echo "feat: verified lender offers from ENS and the chain" ;;
    A4) echo "feat: market deployment, lender accounts and mandate" ;;
    A5) echo "feat: HCS audit log and agent orchestrator" ;;
    A6) echo "feat: agent screen, preview API and guarded signing routes" ;;
    *) echo "unknown" ;;
  esac
}

codex_run() { # sandbox, name, prompt
  for attempt in 1 2; do
    codex exec -C "$ROOT" -c model_reasoning_effort="xhigh" -s "$1" \
      -c sandbox_workspace_write.network_access=true \
      -o "$LOGS/$2.md" "$3" >"$LOGS/$2.log" 2>&1 </dev/null && return 0
    echo "    $2 failed (attempt $attempt)"
    [ "$attempt" = 1 ] && sleep 300
  done
  return 1
}

gates() { # name, step
  {
    yarn next:check-types && yarn next:lint && yarn workspace @sh/nextjs test || return 1
    case "$2" in A4 | A5 | A6) (cd packages/foundry && forge test) || return 1 ;; esac
    case "$2" in A6) yarn next:build || return 1 ;; esac
  } >"$LOGS/$1.log" 2>&1
}

fix_until_green() { # step, tag
  gates "$1-$2-gates" "$1" && return 0
  codex_run workspace-write "$1-$2-gatefix" "$COMMON
The gates for step $1 fail. The output is in $LOGS/$1-$2-gates.log. Fix the cause; never skip or delete a test." || return 1
  gates "$1-$2-gates-again" "$1"
}

for step in "$@"; do
  [ "$(subject "$step")" != "unknown" ] || { echo "STOP: unknown step $step"; exit 1; }
  echo "=== $step build $(date +%H:%M)"
  codex_run workspace-write "$step-build" "$COMMON Do only step $step of section 6." || { echo "STOP: $step build"; exit 1; }
  fix_until_green "$step" build || { echo "STOP: $step gates red"; exit 1; }

  echo "=== $step review $(date +%H:%M)"
  codex_run read-only "$step-review" "You are a strict independent reviewer. Edit nothing. Review the uncommitted work for step $step (git status, git diff and untracked files under packages/nextjs and docs) against docs/GOAL-codex-overnight.md. Report only verified defects: correctness, money or security bugs, broken hard rules, missing required parts, tests that cannot fail. Give file:line, a failure scenario and a fix. End with exactly one line: VERDICT: CLEAN or VERDICT: FIX." || { echo "STOP: $step review"; exit 1; }
  if grep -q "VERDICT: FIX" "$LOGS/$step-review.md"; then
    echo "=== $step fix $(date +%H:%M)"
    codex_run workspace-write "$step-fix" "$COMMON
An independent review of step $step is in $LOGS/$step-review.md. Fix every real finding, failing test first. Record any finding you reject, and why, in docs/ai/report.md." || { echo "STOP: $step fix"; exit 1; }
    fix_until_green "$step" fix || { echo "STOP: $step gates red after fix"; exit 1; }
  fi

  paths=(packages/nextjs package.json yarn.lock docs)
  [ "$step" = A3 ] && paths+=(packages/ens)
  git add -A -- "${paths[@]}"
  key="$(sed -n 's/^HEDERA_OPERATOR_KEY=0x//p' packages/nextjs/.env.local | tr -d '\r')"
  if [ -n "$key" ] && git diff --cached | grep -qF "$key"; then echo "STOP: a key is staged"; exit 1; fi
  git commit -q -m "$(subject "$step")" >"$LOGS/$step-commit.log" 2>&1 || { echo "STOP: $step commit"; exit 1; }
  echo "=== $step done $(git log --oneline -1)"
done
echo "=== run finished $(date +%H:%M)"
