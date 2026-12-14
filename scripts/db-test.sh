#!/usr/bin/env bash
# Applies database/NNN_*.sql migrations and runs database/tests against an ephemeral local PostgreSQL cluster.
# Usage: scripts/db-test.sh   (needs PostgreSQL 15+ server binaries; PGBIN overrides discovery)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"; PORT="${PGPORT:-55432}"
RUN=()
if [ "$(id -u)" = 0 ]; then id pgtest >/dev/null 2>&1 || useradd -M pgtest; chown pgtest "$WORK"; RUN=(runuser -u pgtest --); fi
cleanup() { "${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
"${RUN[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null
psql_run() { PGOPTIONS="-c client_min_messages=$1" psql -X -q -t -A -v ON_ERROR_STOP=1 -h "$WORK" -p "$PORT" -U postgres -d postgres -f "$2"; }

psql_run warning "$ROOT/database/tests/00_supabase_shim.sql"
for f in "$ROOT"/database/[0-9][0-9][0-9]_*.sql; do echo "migrate: $(basename "$f")"; psql_run warning "$f"; done
for f in "$ROOT"/database/tests/[1-9]*.sql; do
  echo "test: $(basename "$f")"
  psql_run notice "$f" 2>&1 | sed -n 's/^psql:[^ ]* NOTICE:  /  /p; /ALL TESTS PASSED/p; /ERROR/p'
done
