#!/usr/bin/env bash
# B83: Playwright browser install for CI with bounded retries. `--with-deps` runs apt-get, which fails intermittently on
# mirror sync or lock contention; a transient failure should not fail the pipeline, a persistent one must.
#   usage: scripts/ci/install-browsers.sh chromium | "firefox webkit"
set -euo pipefail
browsers=${1:?browsers}
export DEBIAN_FRONTEND=noninteractive
for attempt in 1 2 3 4; do
  # apt-level retries and timeouts for the dependency step (honoured by the apt-get calls Playwright makes)
  echo 'Acquire::Retries "3"; Acquire::http::Timeout "30"; Acquire::https::Timeout "30";' | sudo tee /etc/apt/apt.conf.d/80-ci-retries >/dev/null
  # shellcheck disable=SC2086
  # a download that hangs counts as a failed attempt
  if timeout -k 10 300 npx playwright install --with-deps $browsers; then exit 0; fi
  echo "playwright install attempt $attempt failed; waiting before retry" >&2
  sleep $((attempt * 15))
  sudo apt-get update -q || true
done
echo "playwright install failed after 4 attempts" >&2
exit 1
