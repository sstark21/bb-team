#!/usr/bin/env bash
# deploy.sh [host] — copy server/ and deploy/ to the host and (re)start the room.
# Never copies .env, data, backups or tunnel credentials; those live only on the host.
set -euo pipefail
HOST="${1:-${TEAM_HOST:-projects}}"
DEST="${TEAM_DIR:-/srv/bb-team}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
(cd "$ROOT/server" && bun test test >/dev/null) && (cd "$ROOT/plugin" && bun test lib >/dev/null)
ssh "$HOST" "mkdir -p '$DEST/data' '$DEST/backups' && chown -R 1000:1000 '$DEST/data' '$DEST/backups'"
rsync -az --delete \
  --exclude 'node_modules' --exclude 'dist' --exclude 'data/' --exclude '.env' \
  --exclude 'tunnel/*.json' --exclude 'tunnel/config.yml' --exclude 'tunnel/cert.pem' \
  "$ROOT/server" "$ROOT/deploy" "$ROOT/.dockerignore" "$HOST:$DEST/"
ssh "$HOST" "mkdir -p '$DEST/plugin/lib'"
rsync -az "$ROOT/plugin/lib/protocol.ts" "$HOST:$DEST/plugin/lib/protocol.ts"
ssh "$HOST" "cd '$DEST/deploy' && { [ -f .env ] || cp .env.example .env; } && docker compose --env-file .env up -d --build && sleep 3 && ./team-admin status"
