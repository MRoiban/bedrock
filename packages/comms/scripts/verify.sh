#!/usr/bin/env bash
# One command for agents and the integrator: typecheck, tests, migration check, worker checks.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=()
step() { local name=$1; shift; if "$@" >${TMPDIR:-/tmp}/comms-verify-$$-$name.log 2>&1; then echo "ok   $name"; else echo "FAIL $name (log: ${TMPDIR:-/tmp}/comms-verify-$$-$name.log)"; tail -20 ${TMPDIR:-/tmp}/comms-verify-$$-$name.log; fail+=("$name"); fi; }
step typecheck bun run typecheck
step test bun test --timeout 60000
step migrations bedrock db check
step worker-typecheck bash -c "cd worker && bun run typecheck"
step worker-test bash -c "cd worker && bun test"
if ((${#fail[@]})); then echo "VERIFY FAIL: ${fail[*]}"; exit 1; fi
echo "VERIFY PASS"
