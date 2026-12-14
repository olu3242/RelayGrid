#!/usr/bin/env bash
# Migration consistency: unique 14-digit timestamps, strictly increasing, snake_case names, no edits to
# migrations already on the base branch (pass BASE_REF to enable that check).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; prev=""
for f in "$ROOT"/supabase/migrations/*.sql; do
  b="$(basename "$f")"
  [[ "$b" =~ ^([0-9]{14})_[a-z0-9_]+\.sql$ ]] || { echo "bad migration name: $b"; exit 1; }
  ts="${BASH_REMATCH[1]}"; [[ -z "$prev" || "$ts" > "$prev" ]] || { echo "non-increasing timestamp: $b"; exit 1; }
  prev="$ts"
done
if [ -n "${BASE_REF:-}" ]; then
  changed="$(git -C "$ROOT" diff --name-only --diff-filter=MD "$BASE_REF"...HEAD -- supabase/migrations || true)"
  [ -z "$changed" ] || { echo "migrations already on $BASE_REF were modified: $changed"; exit 1; }
fi
echo "migrations: ok ($(ls "$ROOT"/supabase/migrations/*.sql | wc -l) files)"
