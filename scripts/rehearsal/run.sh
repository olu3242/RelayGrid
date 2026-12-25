#!/usr/bin/env bash
# B69 seven-day integrated rehearsal. Each run uses its own disposable database under a controlled clock (libfaketime):
# real migrations, RPCs, worker, pricing, planner, dispatch and ledger; synthetic providers.
# Demand and scenario injections are reproducible (named seeded streams); execution outcomes vary within a band because
# planner tie-breaks follow database-generated identifiers and the database clock advances in real time between events,
# so each model is run RUNS times and reported as a range.
#   scripts/rehearsal/run.sh            # A, B and C, RUNS=3
#   RUNS=1 scripts/rehearsal/run.sh B   # one model, one run
# Evidence: docs/execution/evidence/seven-day-<M>.json (last run), seven-day-<M>-run<i>.json, seven-day-summary.json
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v faketime >/dev/null || { echo "libfaketime is required (apt-get install -y faketime)"; exit 2; }
models=(A B C); [ $# -gt 0 ] && models=("$@")
runs="${RUNS:-3}"; ev=docs/execution/evidence; rc=0
for m in "${models[@]}"; do
  for i in $(seq 1 "$runs"); do
    echo "== model $m run $i"
    RG_CLOCK="2027-02-07 12:00:00" REHEARSAL_MODEL="$m" scripts/with-db.sh npx tsx scripts/rehearsal/seven-day.ts || rc=1
    cp "$ev/seven-day-$m.json" "$ev/seven-day-$m-run$i.json"
  done
done
npx tsx scripts/rehearsal/summarize.ts
exit $rc
