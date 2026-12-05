#!/usr/bin/env bash
# Runs docs/BUILD-PLAN.md task by task with Codex. Codex's sandbox cannot write .git, so this script runs the
# gates, an independent review and the commit, and nothing waits for an approval.
#
#   bash docs/ai/run-plan.sh check          readiness only, no Codex
#   bash docs/ai/run-plan.sh                tasks 0-6 and 12-14; 7-11 too when OVERNIGHT_TESTNET_GO=yes
#   bash docs/ai/run-plan.sh 8 9 10         only these tasks
#
# OVERNIGHT_TESTNET_GO=yes is the owner's go for signing on Hedera testnet and Sepolia. Set it yourself.
set -u
cd "$(dirname "$0")/../.." || exit 1
ROOT="$(pwd -W 2>/dev/null || pwd)"
LOGS="${LOGS:-$ROOT/../overnight-logs}"
GO="${OVERNIGHT_TESTNET_GO:-no}"
ADDRESS=0x4a1f5290801049822C7b03C512C5Fd7098D0025d
WEB_ENV=packages/nextjs/.env.local
FORGE="$HOME/.foundry/bin/forge"
mkdir -p "$LOGS"
LOGS="$(cd "$LOGS" && (pwd -W 2>/dev/null || pwd))"
# PATH entries must be in /c/... form: a drive letter would split at its colon.
unixpath() { cygpath -u "$1" 2>/dev/null || echo "$1"; }
export PATH="$(unixpath "$ROOT")/tools/bin:$(unixpath "$HOME")/.foundry/bin:$PATH"

subject() {
  case "$1" in
    0) echo "chore: record baseline gates" ;;
    1) echo "test: cover announcement assessment gaps" ;;
    2) echo "fix: bounded ENS records, threshold record, strict decoding, resumable registration" ;;
    3) echo "feat: verified lender offers from ENS and the chain" ;;
    4) echo "feat: market deployment, lender accounts and mandate" ;;
    5) echo "feat: HCS audit log and agent orchestrator" ;;
    6) echo "feat: agent screen, preview API and guarded signing routes" ;;
    7) echo "chore: testnet gate results" ;;
    8) echo "feat: live thin slice on Hedera testnet" ;;
    9) echo "feat: ENS lender names on Sepolia" ;;
    10) echo "feat: live trap demo" ;;
    11) echo "feat: guardian approval, refinance and early repayment" ;;
    12) echo "docs: hosting runbook" ;;
    13) echo "docs: README, AI disclosure and demo script" ;;
    14) echo "chore: final review fixes" ;;
    *) echo "" ;;
  esac
}

live() { [ "$1" -ge 7 ] && [ "$1" -le 11 ]; }

wei() { # rpc url
  curl -s -m 30 -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$ADDRESS\",\"latest\"]}" "$1" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(Number(BigInt(JSON.parse(s).result))/1e18)}catch{console.log("unknown")}})'
}

has() { grep -qE "^$1=.+" "$WEB_ENV"; }

# Fills HEDERA_OPERATOR_ID from the mirror node once the address is funded. Prints no other line of the file.
operator_id() {
  has HEDERA_OPERATOR_ID && return 0
  node -e '
    const fs = require("fs"), [file, address] = process.argv.slice(1);
    fetch("https://testnet.mirrornode.hedera.com/api/v1/accounts/" + address)
      .then(r => r.json())
      .then(body => {
        if (!body.account) process.exit(1);
        const text = fs.readFileSync(file, "utf8"), line = "HEDERA_OPERATOR_ID=" + body.account;
        fs.writeFileSync(file, /^HEDERA_OPERATOR_ID=.*$/m.test(text) ? text.replace(/^HEDERA_OPERATOR_ID=[^\r\n]*/m, line) : text + "\n" + line + "\n");
        console.log("HEDERA_OPERATOR_ID set to " + body.account);
      })
      .catch(() => process.exit(1));
  ' "$WEB_ENV" "$ADDRESS"
}

ready() { # task: prints what is missing
  local hbar eth
  case "$1" in
    7)
      hbar="$(wei https://testnet.hashio.io/api)"
      node -e 'process.exit(Number(process.argv[1]) >= 100 || require("fs").existsSync("packages/nextjs/.desk.json") ? 0 : 1)' "$hbar" ||
        { echo "needs at least 100 testnet HBAR on $ADDRESS (has $hbar)"; return 1; }
      operator_id || { echo "the mirror node has no account for $ADDRESS yet"; return 1; } ;;
    8 | 10 | 11)
      has ANTHROPIC_API_KEY || { echo "needs ANTHROPIC_API_KEY in $WEB_ENV"; return 1; }
      [ -f packages/nextjs/.desk.json ] || { echo "needs task 7 first (.desk.json)"; return 1; } ;;
    9)
      eth="$(wei https://ethereum-sepolia-rpc.publicnode.com)"
      node -e 'process.exit(Number(process.argv[1]) >= 0.03 ? 0 : 1)' "$eth" ||
        { echo "needs about 0.05 Sepolia ETH on $ADDRESS (has $eth)"; return 1; } ;;
  esac
}

gates() { # name, task
  {
    yarn next:check-types && yarn next:lint && yarn workspace @sh/nextjs test || return 1
    npm --prefix packages/ens run check && npm --prefix packages/ens test || return 1
    if [ "$2" -ge 4 ]; then
      rm -rf packages/foundry/.forge-run && mkdir packages/foundry/.forge-run &&
        printf '[profile.default]\n' >packages/foundry/.forge-run/foundry.toml || return 1
      (cd packages/foundry/.forge-run && "$FORGE" test --root .. --offline --summary)
      local status=$?
      rm -rf packages/foundry/.forge-run
      [ "$status" = 0 ] || return 1
    fi
    if [ "$2" -ge 6 ]; then yarn next:build || return 1; fi
  } >"$LOGS/$1.log" 2>&1
}

if [ "${1:-}" = check ]; then
  for tool in node codex git curl; do command -v "$tool" >/dev/null || echo "MISSING tool: $tool"; done
  [ -x "$FORGE" ] || [ -x "$FORGE.exe" ] || echo "MISSING forge in ~/.foundry/bin"
  for dir in packages/nextjs/node_modules packages/ens/node_modules; do [ -d "$dir" ] || echo "MISSING $dir"; done
  for name in HEDERA_OPERATOR_KEY ANTHROPIC_API_KEY DEMO_ADMIN_TOKEN; do has "$name" && echo "set: $name" || echo "MISSING: $name"; done
  [ -f packages/ens/.env ] && echo "set: packages/ens/.env" || echo "MISSING: packages/ens/.env"
  echo "Hedera testnet HBAR: $(wei https://testnet.hashio.io/api) (setup needs 100)"
  echo "Sepolia ETH: $(wei https://ethereum-sepolia-rpc.publicnode.com) (needs about 0.05)"
  echo "running offline gates, a few minutes"
  gates check 6 && echo "gates: green" || echo "gates: RED, see $LOGS/check.log"
  git status --short
  exit 0
fi

# A service outage (model at capacity, dropped stream) does not use up an attempt. The same Codex session is
# resumed, so finished work and sent transactions are remembered, and every second retry uses the other model.
codex_run() { # sandbox, name, prompt, attempts
  local failures=0 outages=0 session="" model=gpt-6.1-sol prompt="$3" log="$LOGS/$2.log" where
  : >"$log"
  while :; do
    if [ -n "$session" ]; then where=(resume "$session" -c sandbox_mode="$1"); else where=(-C "$ROOT" -s "$1"); fi
    codex exec "${where[@]}" -m "$model" -c model_reasoning_effort="xhigh" \
      -c sandbox_workspace_write.network_access=true \
      -o "$LOGS/$2.md" "$prompt" >"$log.last" 2>&1 </dev/null && { cat "$log.last" >>"$log"; return 0; }
    cat "$log.last" >>"$log"
    [ -n "$session" ] || session="$(grep -m1 -oE '^session id: [0-9a-f-]+' "$log.last" | awk '{print $3}')"
    [ -n "$session" ] && prompt="The run was interrupted. Continue the same job from where it stopped. Check the working tree and the state files first, never repeat a transaction that already succeeded, and finish with the report the job asks for."
    if tail -n 6 "$log.last" | grep -qiE '^ERROR:.*(at capacity|overloaded|stream disconnected|internal server error|service unavailable|bad gateway|too many requests|timed out|connection (reset|closed))'; then
      outages=$((outages + 1))
      [ "$outages" -le 30 ] || { echo "    $2: the service stayed unavailable, see $log"; return 1; }
      if [ $((outages % 2)) -eq 0 ]; then model=gpt-6-sol; else model=gpt-6.1-sol; fi
      echo "    $2: service busy ($outages), next try with $model $(date +%H:%M)"
      sleep $((outages < 3 ? 60 : 300))
    else
      failures=$((failures + 1))
      echo "    $2 failed (attempt $failures), see $log"
      [ "$failures" -lt "$4" ] || return 1
      sleep 300
    fi
  done
}

blocked() { # task
  [ -f docs/ai/BLOCKED.md ] || return 1
  mv docs/ai/BLOCKED.md "$LOGS/task-$1-blocked.md"
  echo "STOP: task $1 needs the owner:"
  cat "$LOGS/task-$1-blocked.md"
}

green() { # task, tag, rules
  gates "task-$1-$2-gates" "$1" && return 0
  sleep 60
  gates "task-$1-$2-gates-retry" "$1" && return 0
  codex_run workspace-write "task-$1-$2-gatefix" "$3
The gates for task $1 fail. The output is in $LOGS/task-$1-$2-gates-retry.log. Fix the cause; never skip or delete a test. Send no transaction while fixing." 2 || return 1
  gates "task-$1-$2-gates-again" "$1"
}

# Fails unless the staged diff is free of every key, token and secret held in the local secret files. Only
# fields named like a secret count, so transaction hashes and ids in those files can still appear in reports.
clean() {
  node -e '
    const fs = require("fs"), path = require("path"), secrets = new Set(), named = /key|secret|token/i;
    const add = value => {
      const text = String(value).trim().replace(/^["\x27]|["\x27]$/g, "").toLowerCase();
      if (text.length < 16) return;
      secrets.add(text);
      for (const hex of text.match(/[0-9a-f]{64}/g) || []) secrets.add(hex);
    };
    const walk = (value, name) => {
      if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
      else if (named.test(name)) add(value);
    };
    const web = "packages/nextjs";
    for (const file of [web + "/.env.local", "packages/ens/.env"]) {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const at = line.indexOf("=");
        if (at > 0 && !line.startsWith("#") && named.test(line.slice(0, at))) add(line.slice(at + 1));
      }
    }
    const json = [web + "/.desk.json"];
    for (const dir of [".", web, "packages/ens"])
      for (const name of fs.readdirSync(dir))
        if (/^\.(overnight|register-).*\.json$/.test(name)) json.push(path.join(dir, name));
    for (const file of json) if (fs.existsSync(file)) walk(JSON.parse(fs.readFileSync(file, "utf8")), "");
    const diff = require("child_process").execFileSync("git", ["diff", "--cached"], { maxBuffer: 1 << 28 });
    const text = diff.toString().toLowerCase();
    process.exit([...secrets].some(secret => text.includes(secret)) ? 1 : 0);
  '
}

# Copies a review into the repository without this machine's paths.
publish() { # from, to
  node -e '
    const fs = require("fs"), os = require("os"), [from, to, root] = process.argv.slice(1);
    let text = fs.readFileSync(from, "utf8");
    for (const [real, shown] of [[root, "<repo>"], [os.homedir(), "<home>"]]) {
      const parts = real.split(/[\\\/]+/).filter(Boolean).map(p => p.replace(/[.*+?^$()|[\]{}]/g, "\\$&"));
      parts[0] = "(?:/mnt/c|/c|" + parts[0] + ")";
      text = text.replace(new RegExp(parts.join("[\\\\/]+"), "gi"), shown);
    }
    fs.writeFileSync(to, text);
  ' "$1" "$2" "$ROOT"
}

tasks=("$@")
if [ ${#tasks[@]} -eq 0 ]; then
  tasks=(0 1 2 3 4 5 6)
  [ "$GO" = yes ] && tasks+=(7 8 9 10 11)
  tasks+=(12 13 14)
fi

for task in "${tasks[@]}"; do
  title="$(subject "$task")"
  [ -n "$title" ] || { echo "STOP: unknown task $task"; exit 1; }
  rules="Read docs/BUILD-PLAN.md and obey its Global Constraints. You run under docs/ai/run-plan.sh: do not commit and do not start your own review, the runner does both. Yarn is tools/bin/yarn; Forge is in ~/.foundry/bin; make is not installed. If something only the owner can give is missing (funds, a key, the go, a decision the plan does not settle), leave the tree working, write the exact need to docs/ai/BLOCKED.md and stop."
  attempts=2
  if live "$task"; then
    [ "$GO" = yes ] || { echo "STOP: task $task signs on testnet; set OVERNIGHT_TESTNET_GO=yes to give your go"; exit 2; }
    missing="$(ready "$task")" || { echo "STOP: task $task $missing"; exit 2; }
    [ -n "$missing" ] && echo "    $missing"
    rules="$rules The owner started this run with OVERNIGHT_TESTNET_GO=yes. That is their go for tasks 7 to 11 on Hedera testnet and Sepolia: create and fund demo accounts, deploy contracts, run loans, register and edit ENS names. It does not cover pushing, deploying the web app or submitting. Never send on a mainnet. Record every transaction link in docs/ai/report.md."
    attempts=1
  else
    rules="$rules This task has no go for testnet signing: sign and broadcast nothing on a real network."
  fi

  echo "=== task $task build $(date +%H:%M)"
  codex_run workspace-write "task-$task-build" "$rules Do only task $task." "$attempts" || { echo "STOP: task $task build"; exit 1; }
  blocked "$task" && exit 2
  green "$task" build "$rules" || { echo "STOP: task $task gates red"; exit 1; }

  echo "=== task $task review $(date +%H:%M)"
  review="You are a strict independent reviewer. Edit nothing, sign nothing, open no .env, .desk.json or .overnight.json file. Review the uncommitted work for task $task of docs/BUILD-PLAN.md (git status, git diff and untracked files). Report only verified defects: correctness, money or security bugs, broken Global Constraints, missing required parts, tests that cannot fail, claims without evidence. Give file:line, a failure scenario and a fix. End with exactly one line: VERDICT: CLEAN or VERDICT: FIX."
  for attempt in 1 2; do
    codex_run read-only "task-$task-review" "$review" 2 || { echo "STOP: task $task review"; exit 1; }
    grep -qE "VERDICT: (CLEAN|FIX)" "$LOGS/task-$task-review.md" && break
    [ "$attempt" = 2 ] && { echo "STOP: task $task review gave no verdict"; exit 1; }
  done
  publish "$LOGS/task-$task-review.md" "docs/ai/reviews/task-$task-review.md"
  if grep -q "VERDICT: FIX" "$LOGS/task-$task-review.md"; then
    echo "=== task $task fix $(date +%H:%M)"
    codex_run workspace-write "task-$task-fix" "$rules
An independent review of task $task is in docs/ai/reviews/task-$task-review.md. Fix every real finding, failing test first. Record any finding you reject, and why, in docs/ai/report.md. Do not repeat a transaction that already succeeded." "$attempts" || { echo "STOP: task $task fix"; exit 1; }
    blocked "$task" && exit 2
    green "$task" fix "$rules" || { echo "STOP: task $task gates red after fix"; exit 1; }
  fi

  git add -A
  clean || { echo "STOP: a secret value may be staged, or the check failed; nothing committed"; exit 1; }
  if git diff --cached --quiet; then
    echo "=== task $task done, nothing to commit"
  else
    git commit -q -m "$title" >"$LOGS/task-$task-commit.log" 2>&1 || { echo "STOP: task $task commit"; exit 1; }
    echo "=== task $task done $(git log --oneline -1)"
  fi
done
echo "=== run finished $(date +%H:%M)"
