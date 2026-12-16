#!/usr/bin/env bash
# B52 supply-chain and secret hygiene (no network, no third-party actions):
#   1. no tracked file contains a credential-shaped string (live keys, private keys, tokens, service JWTs)
#   2. no environment file is tracked (only .env.example)
#   3. every locked package resolves from the public npm registry with an integrity hash (no git/http/file tarballs)
# `npm audit --audit-level=high` runs as its own CI step (it needs the registry).
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0

# 1. credential patterns. Test fixtures build fake secrets at runtime ("whsec_" + "c".repeat(26)) so they never match.
patterns=(
  'AKIA[0-9A-Z]{16}'                                   # AWS access key id
  '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----'              # PEM private keys
  '(sk|rk)_live_[0-9A-Za-z]{16,}'                      # Stripe live secret / restricted keys
  'whsec_[0-9A-Za-z]{24,}'                             # webhook signing secrets (literal)
  'gh[pousr]_[0-9A-Za-z]{36}'                          # GitHub tokens
  'github_pat_[0-9A-Za-z_]{40,}'
  'xox[abprs]-[0-9A-Za-z-]{10,}'                       # Slack tokens
  'sk-ant-[0-9A-Za-z_-]{20,}'                          # Anthropic API keys
  'sk-[A-Za-z0-9]{40,}'                                # OpenAI-style keys
  'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}'   # signed JWTs (e.g. a Supabase service_role key)
)
for p in "${patterns[@]}"; do
  if hits=$(git grep -nIE -e "$p" -- . ':!scripts/supply-chain-check.sh' ':!package-lock.json' 2>/dev/null); then
    echo "secret-scan: credential-shaped string matching /$p/:"; echo "$hits" | cut -c1-160; fail=1
  fi
done

# 2. tracked environment files
if envs=$(git ls-files | grep -E '(^|/)\.env($|\.)' | grep -vE '\.env\.example$'); then
  echo "secret-scan: tracked environment file(s): $envs"; fail=1
fi

# 3. lockfile sources
node -e '
const lock = require("./package-lock.json"); const bad = [];
for (const [name, p] of Object.entries(lock.packages || {})) {
  if (!name || p.link || p.inBundle) continue;                     // root, workspace links, bundled deps (covered by the parent tarball hash)
  if (!p.resolved || !p.resolved.startsWith("https://registry.npmjs.org/")) bad.push(`${name}: ${p.resolved || "no resolved URL"}`);
  else if (!p.integrity || !/^sha(256|384|512)-/.test(p.integrity)) bad.push(`${name}: missing integrity hash`);
}
if (bad.length) { console.log("lockfile: packages outside the public registry or without integrity:\n" + bad.slice(0, 30).join("\n")); process.exit(1); }
console.log(`lockfile: ${Object.keys(lock.packages).length - 1} packages, all from registry.npmjs.org with integrity hashes`);
' || fail=1


# 4. B83 (L22): GitHub Actions references. Each `uses:` is pinned to a full commit SHA or explicitly listed (with a reason)
# in .github/action-pins.txt. A new, unlisted action on a mutable tag fails the check.
while IFS= read -r ref; do
  [[ "$ref" =~ @[0-9a-f]{40}$ ]] && continue
  if ! grep -qE "^${ref//./\\.}[[:space:]]+[^[:space:]]" .github/action-pins.txt 2>/dev/null; then
    echo "actions: $ref is neither SHA-pinned nor listed in .github/action-pins.txt"; fail=1
  fi
done < <(grep -hoE 'uses:[[:space:]]*[^[:space:]#]+' .github/workflows/*.yml | sed -E 's/uses:[[:space:]]*//' | sort -u)

[ "$fail" = 0 ] && echo "supply-chain: ok" || { echo "supply-chain: FAILED"; exit 1; }
