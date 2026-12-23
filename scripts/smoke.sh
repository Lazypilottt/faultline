#!/usr/bin/env bash
# Two-minute smoke runs of one system, one fault mix each, at a fixed seed.
# Usage: scripts/smoke.sh <system> [parallel] [fault mix ...]
set -uo pipefail
cd "$(dirname "$0")/.."
system=$1
parallel=${2:-4}
shift; shift || true
mixes=("$@")
[ ${#mixes[@]} -gt 0 ] || mixes=(kill pause@35s-45s partition@20s-45s restart-db)
mkdir -p runs/smoke
printf '%s\0' "${mixes[@]}" | xargs -0 -P "$parallel" -I{} bash -c '
  log="runs/smoke/$1-$(tr -c "a-z0-9\n" - <<<"$2").log"
  pnpm -s faultline run --system "$1" --faults "$2" --seed 42 --duration 2m \
    --intensity 4 --drain-timeout 5m ${SMOKE_ARGS:-} >"$log" 2>&1
  echo "=== $1 $2 (exit $?)"; grep -v "^\(preparing\|starting\|running\|healing\)" "$log"
' _ "$system" {}
