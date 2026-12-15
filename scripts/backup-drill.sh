#!/usr/bin/env bash
# B33 / G48 local backup and restoration drill. Disposable synthetic data only; never touches a hosted database.
#  1. ephemeral source cluster: migrations + synthetic seed + integration suite activity + one delivery with photo evidence
#  2. backup: pg_dumpall --globals-only, pg_dump -Fc, evidence directory archive
#  3. restore into a SECOND, freshly initialised cluster, plus the evidence archive into a new directory
#  4. validate row counts, ledger balance, evidence hashes, audit continuity, memberships, order state, schema
# Writes docs/execution/evidence/backup-drill-latest.json with measured durations.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${DRILL_INNER:-}" ]; then DRILL_INNER=1 exec "$ROOT/scripts/with-db.sh" "$0" "$@"; fi

PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
OUT="$ROOT/docs/execution/evidence"; mkdir -p "$OUT"
W="$(mktemp -d)"; P2=55439; RUN=()
if [ "$(id -u)" = 0 ]; then chown pgtest "$W"; chmod 755 "$W"; RUN=(runuser -u pgtest --); fi
stop2() { "${RUN[@]}" "$PGBIN/pg_ctl" -D "$W/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$W"; }
trap stop2 EXIT
ms() { date +%s%3N; }

echo "drill: generating synthetic activity"
mkdir -p "$EVIDENCE_DIR"
(cd "$ROOT" && npx vitest run --config vitest.integration.config.ts >/dev/null)
(cd "$ROOT" && npx tsx scripts/backup-drill-seed.ts)

echo "drill: backup"
t0=$(ms)
"$PGBIN/pg_dumpall" --globals-only --no-role-passwords > "$W/globals.sql"
"$PGBIN/pg_dump" -Fc -d relaygrid -f "$W/relaygrid.dump"
tar -C "$EVIDENCE_DIR" -czf "$W/evidence.tgz" .
t1=$(ms)

echo "drill: restore into a fresh cluster"
"${RUN[@]}" "$PGBIN/initdb" -D "$W/data" -U postgres -A trust >/dev/null
"${RUN[@]}" "$PGBIN/pg_ctl" -D "$W/data" -o "-p $P2 -k $W -c listen_addresses=''" -l "$W/pg.log" -w start >/dev/null
r() { PGHOST="$W" PGPORT="$P2" PGUSER=postgres "$@"; }
r psql -X -q -v ON_ERROR_STOP=0 -d postgres -f "$W/globals.sql" >/dev/null 2>&1 || true   # 'postgres' role already exists
r psql -X -q -d postgres -c "create database relaygrid"
r "$PGBIN/pg_restore" --exit-on-error -d relaygrid "$W/relaygrid.dump"
mkdir -p "$W/evidence" && tar -C "$W/evidence" -xzf "$W/evidence.tgz"
t2=$(ms)

echo "drill: validate"
DST="postgresql://postgres@localhost/relaygrid?host=$W&port=$P2"
set +e
REPORT="$(cd "$ROOT" && npx tsx scripts/backup-drill-validate.ts "$DATABASE_URL" "$DST" "$EVIDENCE_DIR" "$W/evidence")"; rc=$?
set -e
t3=$(ms)
SHA="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
node -e '
const [rep, b, r, v, sha, size] = process.argv.slice(1); const j = JSON.parse(rep);
console.log(JSON.stringify({ scenario: "G48", environment: "local disposable PostgreSQL clusters (synthetic data)", commit: sha, at: new Date().toISOString(),
  durations_ms: { backup: +b, restore: +r, validate: +v, recovery_total: +b + +r + +v }, dump_bytes: +size, ...j }, null, 2));' \
  "$REPORT" $((t1-t0)) $((t2-t1)) $((t3-t2)) "$SHA" "$(stat -c %s "$W/relaygrid.dump")" | tee "$OUT/backup-drill-latest.json"
exit $rc
