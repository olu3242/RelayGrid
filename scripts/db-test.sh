#!/usr/bin/env bash
# Applies supabase/migrations to an empty ephemeral PostgreSQL cluster, then runs each tests/db/NN_*.sql
# in its own database cloned from the migrated template. Exit code != 0 on any failure.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"; PORT="${PGPORT:-55432}"
RUN=()
if [ "$(id -u)" = 0 ]; then id pgtest >/dev/null 2>&1 || useradd -M pgtest; chown pgtest "$WORK"; RUN=(runuser -u pgtest --); fi
cleanup() { "${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
[ -n "${KEEP_DB:-}" ] || trap cleanup EXIT
"$ROOT/scripts/check-migrations.sh"
"${RUN[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null
export PGHOST="$WORK" PGPORT="$PORT" PGUSER=postgres
q() { PGOPTIONS="-c client_min_messages=$1" psql -X -q -t -A -v ON_ERROR_STOP=1 -d "$2" "${@:3}"; }

q warning postgres -c "create database rg_template"
q warning rg_template -f "$ROOT/tests/db/00_supabase_shim.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do echo "migrate: $(basename "$f")"; q warning rg_template -f "$f"; done
[ -f "$ROOT/supabase/seed.sql" ] && { echo "seed: supabase/seed.sql"; q warning rg_template -f "$ROOT/supabase/seed.sql" >/dev/null; }

pass=0; fail=0; failed=()
for f in "$ROOT"/tests/db/[1-9]*.sql; do
  name="$(basename "$f" .sql)"; db="t_${name//[^a-zA-Z0-9]/_}"
  q warning postgres -c "create database $db template rg_template"
  echo "test: $name"
  if out="$(q notice "$db" -f "$f" 2>&1)"; then status=0; else status=1; fi
  printf '%s\n' "$out" | sed -n 's/^psql:[^ ]* NOTICE:  /  /p; /ERROR/p'
  n=$(printf '%s\n' "$out" | grep -c 'NOTICE:  ok - ' || true); pass=$((pass+n))
  if [ $status -ne 0 ]; then fail=$((fail+1)); failed+=("$name"); fi
done
echo "db assertions passed: $pass; failing files: $fail ${failed[*]:-}"
[ -z "${KEEP_DB:-}" ] || echo "KEEP_DB: PGHOST=$WORK PGPORT=$PORT (template rg_template)"
[ "$fail" -eq 0 ]
