#!/usr/bin/env bash
# CI upgrade path: build a database exactly as the B04–B20 baseline left it (migrations + seed taken from
# BASELINE_REF, default 76da1e2), add synthetic activity, then apply every newer migration on top and verify the
# upgrade preserved data and produced the new objects. Disposable local cluster only; never a hosted project.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${BASELINE_REF:-76da1e2}"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
WORK="$(mktemp -d)"; PORT="${PGPORT:-55437}"; RUN=()
if [ "$(id -u)" = 0 ]; then id pgtest >/dev/null 2>&1 || useradd -M pgtest; chown pgtest "$WORK"; RUN=(runuser -u pgtest --); fi
cleanup() { "${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
git -C "$ROOT" cat-file -e "$BASE^{commit}" 2>/dev/null || git -C "$ROOT" fetch -q origin "$BASE" || { echo "baseline $BASE not available"; exit 1; }
"${RUN[@]}" "$PGBIN/initdb" -D "$WORK/data" -U postgres -A trust >/dev/null
"${RUN[@]}" "$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null
export PGHOST="$WORK" PGPORT="$PORT" PGUSER=postgres
q() { PGOPTIONS="-c client_min_messages=warning" psql -X -q -t -A -v ON_ERROR_STOP=1 -d relaygrid "$@"; }
psql -X -q -d postgres -c "create database relaygrid"
git -C "$ROOT" show "$BASE:tests/db/00_supabase_shim.sql" | q -f - >/dev/null

mapfile -t OLD < <(git -C "$ROOT" ls-tree --name-only "$BASE" supabase/migrations/ | sort)
for f in "${OLD[@]}"; do
  # the baseline migration must be byte-identical to the one in this tree (historical migrations are never rewritten)
  cmp -s <(git -C "$ROOT" show "$BASE:$f") "$ROOT/$f" || { echo "historical migration changed since $BASE: $f"; exit 1; }
  git -C "$ROOT" show "$BASE:$f" | q -f - >/dev/null
done
git -C "$ROOT" show "$BASE:supabase/seed/local_demo.sql" | q -f - >/dev/null
# synthetic baseline activity: an order through quote and confirmation, plus ledger and audit rows
q >/dev/null <<'SQL'
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000000a2","role":"authenticated","aal":"aal2"}', false),
       set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a2', false);
set role authenticated;
select public.create_order('10000000-0000-0000-0000-00000000000a', jsonb_build_object('pickup_address','UPG pickup','pickup_postal_code','78205','pickup_lat',29.4252,'pickup_lng',-98.4946,
  'dropoff_address','UPG dropoff','dropoff_postal_code','78209','dropoff_lat',29.476,'dropoff_lng',-98.4651,'recipient_name','Synthetic','recipient_phone','+1 210 555 0100',
  'package_count',1,'weight_grams',1500,'merchant_reference','UPG-1'), 'idem-upgrade-1');
reset role;
SQL
TABLES="public.delivery_orders public.order_events public.organization_memberships public.organizations public.audit_events public.journal_lines public.pricing_policies public.profiles public.courier_profiles auth.users"
q -c "create schema upgrade_check; create table upgrade_check.snap (tbl text, j jsonb)" >/dev/null
for t in $TABLES; do q -c "insert into upgrade_check.snap select '$t', to_jsonb(x) from $t x" >/dev/null; done
baseline_rows="$(q -c "select count(*) from upgrade_check.snap")"
NEW=()
for f in "$ROOT"/supabase/migrations/*.sql; do
  rel="supabase/migrations/$(basename "$f")"; printf '%s\n' "${OLD[@]}" | grep -qx "$rel" && continue
  echo "upgrade: $(basename "$f")"; q -f "$f" >/dev/null; NEW+=("$rel")
done
# every baseline row must still exist with its original values (new columns allowed; nothing rewritten or lost)
lost=0
for t in $TABLES; do
  n="$(q -c "select count(*) from upgrade_check.snap s where s.tbl = '$t' and not exists (select 1 from $t x where to_jsonb(x) @> s.j)")"
  [ "$n" = "0" ] || { echo "upgrade altered or lost $n baseline row(s) in $t"; lost=1; }
done
[ "$lost" = 0 ] || exit 1
for obj in public.courier_sync_receipts public.identity_events public.ops_alerts public.evidence_objects public.payment_intents public.order_recoveries public.financial_assumption_versions; do
  [ "$(q -c "select to_regclass('$obj') is not null")" = "t" ] || { echo "missing after upgrade: $obj"; exit 1; }
done
q -c "select (public.evaluate_alerts()->>'raised')::int >= 0" >/dev/null
q -c "select count(*) from public.routes where route_quality = 'APPROXIMATE' and economic_status is not null" >/dev/null
echo "upgrade path ok: ${#OLD[@]} baseline migrations ($BASE) + ${#NEW[@]} new; $baseline_rows baseline rows preserved unchanged"
