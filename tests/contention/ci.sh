#!/usr/bin/env bash
set -euo pipefail
# Ephemeral CI only. Never create roles or stub Auth on a hosted database.
[[ "${GITHUB_ACTIONS:-}" == true && "${PGHOST:-}" == 127.0.0.1 && "${PGDATABASE:-}" == relaygrid_ci ]] || exit 2
db() { psql -X -qAt -v ON_ERROR_STOP=1 "$@"; }
db <<'SQL'
create role anon;
create role authenticated;
create schema extensions;
create extension pgcrypto with schema extensions;
grant usage on schema extensions to public;
alter database relaygrid_ci set search_path=public,extensions;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
 select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid;
$$;
grant usage on schema auth to authenticated;
SQL
for file in database/*.sql tests/{pilot,custody,requests,batch,order_page}.sql; do
  echo "$file"
  db -f "$file"
done
dir=tests/contention
db -f "$dir/setup.sql"
work=$(mktemp -d)
trap 'db -f "$dir/cleanup.sql"' EXIT
race() {
  local op=$1 winner=$2 second=$3 pid
  PGAPPNAME="pilot-leader-$op" db -c "select * from rg_race.attempt('$op',true)" > "$work/leader" &
  pid=$!
  # Observe the first transaction holding its lock before issuing the second.
  for i in {1..80}; do
    if [[ "$(db -c "select count(*) from pg_locks l join pg_stat_activity a using(pid)
      where a.application_name='pilot-leader-$op' and l.locktype='advisory' and l.granted")" -gt 0 ]]; then
      break
    fi
    sleep .05
  done
  db -c "select * from rg_race.attempt('$op',false)" > "$work/peer"
  wait "$pid"
  cat "$work/leader" "$work/peer"
  grep -Fxq "$winner|t" "$work/leader"
  grep -Fxq "$second|" "$work/peer"
}
race assign assigned 'courier busy'
db -f "$dir/deliver.sql"
race settle settled settled
db -f "$dir/check.sql" | tee "$work/check"
grep -Fxq '1|1|0|t' "$work/check"
