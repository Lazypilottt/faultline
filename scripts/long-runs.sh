#!/usr/bin/env bash
# Long fault runs for the draft reports, over a rotation of fault mixes and seeds.
# Needs a machine of its own: other load distorts the timings.
#
# Usage: scripts/long-runs.sh <hours> <system> [system ...]
# Stop with Ctrl-C. Finished runs stay in runs/, and running it again continues
# with new seeds.
set -uo pipefail
cd "$(dirname "$0")/.."
hours=${1:?usage: scripts/long-runs.sh <hours> <system> [system ...]}
shift
[ $# -gt 0 ] || { echo "name at least one system" >&2; exit 2; }
trap 'echo stopped; exit 130' INT TERM

mixes=(
  none
  kill
  pause@35s-60s
  partition@20s-60s
  restart-db
  kill:db
  kill,pause@5s-45s,partition@5s-45s,restart-db
)
for system in "$@"; do
  state="runs/long-$system.seed"
  mkdir -p runs
  seed=$(cat "$state" 2>/dev/null || echo 1000)
  end=$((SECONDS + hours * 3600))
  while [ $SECONDS -lt $end ]; do
    mix=${mixes[$((seed % ${#mixes[@]}))]}
    echo "$(date +%T) $system, $mix, seed $seed"
    pnpm -s faultline run --system "$system" --faults "$mix" --seed "$seed" \
      --duration 15m --intensity 4 --drain-timeout 10m >"runs/long-$system-$seed.log" 2>&1
    code=$?
    [ $code -eq 130 ] && exit 130
    grep -E 'VIOLATION|^error|harness problem' "runs/long-$system-$seed.log"
    # Engines also run agents, in both styles and under the same faults.
    if grep -q '^workloads:.*agents' "adapters/$system/adapter.yaml"; then
      for style in naive recommended; do
        pnpm -s faultline run --system "$system" --workload agents --style $style --faults kill \
          --seed "$seed" --duration 5m --intensity 12 --drain-timeout 10m \
          >"runs/long-$system-$seed-$style.log" 2>&1
        [ $? -eq 130 ] && exit 130
        grep -E 'VIOLATION|^error|harness problem' "runs/long-$system-$seed-$style.log"
      done
    fi
    seed=$((seed + 1))
    echo "$seed" >"$state"
  done
  pnpm -s faultline report --system "$system"
done
