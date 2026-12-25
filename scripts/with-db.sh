#!/usr/bin/env bash
# Runs a command against an ephemeral local PostgreSQL with the Supabase shim, all migrations and the
# SYNTHETIC local demo seed applied. Exports DATABASE_URL. Never touches a hosted database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"; PORT="${PGPORT:-55433}"
RUN=()
if [ "$(id -u)" = 0 ]; then id pgtest >/dev/null 2>&1 || useradd -M pgtest; chown pgtest "$WORK"; chmod 755 "$WORK"; RUN=(runuser -u pgtest --); fi
cleanup() { "${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
"${RUN[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
# B69: RG_CLOCK="YYYY-MM-DD HH:MM:SS" (UTC) runs this disposable server under libfaketime with its clock read from
# $RG_CLOCK_FILE (exported to the command; inside the cluster directory, format "@YYYY-MM-DD HH:MM:SS") on every call, so a
# rehearsal can move the database clock between simulated days. Off by default; never used for anything but local rehearsals.
CLOCK=()
if [ -n "${RG_CLOCK:-}" ]; then
  FT="$(ls /usr/lib/x86_64-linux-gnu/faketime/libfaketimeMT.so.1 2>/dev/null || true)"
  [ -n "$FT" ] || { echo "RG_CLOCK needs libfaketime (apt-get install faketime)" >&2; exit 2; }
  export RG_CLOCK_FILE="$WORK/clock"; echo "@$RG_CLOCK" > "$RG_CLOCK_FILE"; chmod 644 "$RG_CLOCK_FILE"
  CLOCK=(env LD_PRELOAD="$FT" FAKETIME_TIMESTAMP_FILE="$RG_CLOCK_FILE" FAKETIME_NO_CACHE=1 FAKETIME_DONT_FAKE_MONOTONIC=1 TZ=UTC)
fi
"${RUN[@]}" "${CLOCK[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null
export PGHOST="$WORK" PGPORT="$PORT" PGUSER=postgres
q() { PGOPTIONS="-c client_min_messages=warning" psql -X -q -t -A -v ON_ERROR_STOP=1 -d "$@" >/dev/null; }
q postgres -c "create database relaygrid"
q relaygrid -f "$ROOT/tests/db/00_supabase_shim.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do q relaygrid -f "$f"; done
# RG_SEED=none leaves the database as a new hosted one is: migrated and empty
[ "${RG_SEED:-demo}" = none ] || q relaygrid -f "$ROOT/supabase/seed/local_demo.sql"
export DATABASE_URL="postgresql://postgres@localhost/relaygrid?host=$WORK&port=$PORT"
export AUTH_MODE="${AUTH_MODE:-local}" APP_ENV="${APP_ENV:-local}" EVIDENCE_DIR="${EVIDENCE_DIR:-$WORK/evidence}"
export SESSION_SECRET="${SESSION_SECRET:-local-only-session-secret-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
"$@"
