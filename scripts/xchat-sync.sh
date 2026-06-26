#!/usr/bin/env bash
# Refresh a snapshot of the real Chrome profile, then sync XChat DMs (encrypted +
# plain, full threads, your replies) into the birdclaw store using the REAL
# Google Chrome binary headless on the copy. This is the only config that loads
# full XChat history — bundled Chromium only gets partial backfill, and CDP is
# blocked on the default profile (Chrome 136+). Runs without touching live Chrome.
#
# macOS / mac-mini only. Intended to be driven by a launchd job.
set -uo pipefail

REPO="$HOME/agent-workspace/birdclaw"
SRC="$HOME/Library/Application Support/Google/Chrome"
COPY="$HOME/.birdclaw/chrome-real-copy"
STORE="${BIRDCLAW_HOME:-$HOME/.birdclaw-xchat}"
LIMIT="${XCHAT_LIMIT:-40}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$PATH"

log() { echo "$(date '+%Y-%m-%dT%H:%M:%S') $*"; }

# 1) refresh the profile snapshot (incremental; the user's Chrome can stay open).
log "refreshing profile snapshot -> $COPY"
mkdir -p "$COPY"
cp "$SRC/Local State" "$COPY/Local State" 2>/dev/null || true
rsync -a --delete \
  --exclude Cache --exclude 'Code Cache' --exclude GPUCache \
  --exclude '*ShaderCache' --exclude 'Dawn*Cache' --exclude component_crx_cache \
  "$SRC/Default/" "$COPY/Default/" 2>/dev/null || true
rm -f "$COPY"/Singleton* "$COPY/Default"/Singleton* 2>/dev/null || true

# 2) sync into the store via real Chrome on the copy.
cd "$REPO" || { log "repo missing: $REPO"; exit 1; }
export BIRDCLAW_HOME="$STORE"
export BIRDCLAW_PW_USER_DATA_DIR="$COPY"
export BIRDCLAW_PW_CHANNEL=chrome
export npm_config_engine_strict=false
log "syncing DMs (limit $LIMIT) into $STORE"
./node_modules/.bin/tsx src/cli.ts dms sync --mode playwright --limit "$LIMIT" --refresh

# 3) push the store to wsl-dev (the main agent host) so agents there can query it.
WSL_DEV="${WSL_DEV_HOST:-100.81.219.45}"
if ssh -o BatchMode=yes -o ConnectTimeout=10 "$WSL_DEV" true 2>/dev/null; then
  ssh -o BatchMode=yes "$WSL_DEV" 'mkdir -p ~/.birdclaw-xchat' 2>/dev/null
  if rsync -az "$STORE"/birdclaw.sqlite* "$WSL_DEV:.birdclaw-xchat/" 2>/dev/null; then
    log "pushed store -> wsl-dev"
  else
    log "WARN: push to wsl-dev failed"
  fi
else
  log "WARN: wsl-dev unreachable; skipped push"
fi
log "done"
