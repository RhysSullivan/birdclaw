#!/usr/bin/env bash
# Load X session cookies from the agentcookie sidecar on mac-mini into env,
# without printing them, then exec the given command.
#   bash scripts/run-with-cookies.sh node scripts/pw-probe.mjs
#   bash scripts/run-with-cookies.sh tsx src/cli.ts dms sync --mode playwright
set -euo pipefail

PEER="${BIRDCLAW_COOKIE_PEER:-mac-mini}"

creds="$(ssh -o ConnectTimeout=30 "$PEER" 'bash -s' <<'REMOTE'
db="$HOME/.agentcookie/cookies-plain.db"
echo "AUTH_TOKEN=$(sqlite3 "$db" "SELECT value FROM cookies WHERE host_key='.x.com' AND name='auth_token' LIMIT 1")"
echo "CT0=$(sqlite3 "$db" "SELECT value FROM cookies WHERE host_key='.x.com' AND name='ct0' LIMIT 1")"
REMOTE
)"

while IFS='=' read -r k v; do
  [ -n "$k" ] && export "$k=$v"
done <<< "$creds"

if [ -z "${AUTH_TOKEN:-}" ] || [ -z "${CT0:-}" ]; then
  echo "failed to load cookies from $PEER sidecar" >&2
  exit 1
fi

exec "$@"
