#!/usr/bin/env bash
# deploy.sh [host] — copy server/ and deploy/ to the host and (re)start the room.
# Never copies .env, data, backups or tunnel credentials; those live only on the host.
# The database stays in $DEST/data (outside the synced folders). Before the new
# container starts, the running room is copied to backups/predeploy-<time>.sqlite;
# after it starts, the room must be the same copy (instance id) with no events lost,
# otherwise the script fails loudly with the way back.
# First deploy of a new room (no data/team.sqlite on the host yet): TEAM_INIT=1 deploy/deploy.sh <host>
set -euo pipefail
HOST="${1:-${TEAM_HOST:-projects}}"
DEST="${TEAM_DIR:-/srv/bb-team}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
(cd "$ROOT/server" && bun test test >/dev/null) && (cd "$ROOT/plugin" && bun test lib >/dev/null)

# "instance=… last_event_id=… messages=… members=…" of the running room, empty if it does not answer.
stats() { ssh "$HOST" "[ -x '$DEST/deploy/team-admin' ] && '$DEST/deploy/team-admin' stats" 2>/dev/null | grep '^instance=' || true; }
field() { sed -n "s/.*$2=\([^ ]*\).*/\1/p" <<<"$1"; }

if ! ssh "$HOST" "test -s '$DEST/data/team.sqlite'"; then
  if [ "${TEAM_INIT:-}" != 1 ]; then
    echo "deploy: $HOST has no $DEST/data/team.sqlite, so the new container would start an empty room. Not deploying." >&2
    echo "        Wrong host or TEAM_DIR? A new room on purpose: TEAM_INIT=1 $0 $HOST" >&2
    exit 1
  fi
  echo "deploy: no database on $HOST yet, starting a new room (TEAM_INIT=1)"
fi

before=""
if ssh "$HOST" "docker ps -q --filter label=com.docker.compose.project=bb-team --filter label=com.docker.compose.service=team | grep -q ."; then
  before="$(stats)"
  [ -n "$before" ] || echo "deploy: warning: the running room does not report stats (older server without team-admin stats), cannot compare after the deploy" >&2
  ssh "$HOST" "'$DEST/deploy/team-admin' backup --predeploy" || { echo "deploy: the copy before the deploy failed. Not deploying." >&2; exit 1; }
  echo "deploy: before: $before"
fi

ssh "$HOST" "mkdir -p '$DEST/data' '$DEST/backups' && chown -R 1000:1000 '$DEST/data' '$DEST/backups'"
rsync -az --delete \
  --exclude 'node_modules' --exclude 'dist' --exclude 'data/' --exclude '.env' \
  --exclude 'tunnel/*.json' --exclude 'tunnel/config.yml' --exclude 'tunnel/cert.pem' \
  "$ROOT/server" "$ROOT/deploy" "$ROOT/.dockerignore" "$HOST:$DEST/"
rsync -az --delete --exclude 'node_modules' --exclude 'dist' --exclude '.bb-plugin' "$ROOT/plugin" "$HOST:$DEST/"
ssh "$HOST" "cd '$DEST/deploy' && { [ -f .env ] || cp .env.example .env; } && docker compose --env-file .env up -d --build"

after=""
for _ in $(seq 1 30); do
  after="$(stats)"
  [ -n "$after" ] && break
  sleep 2
done
if [ -z "$after" ]; then
  echo "deploy: the room does not answer after the deploy. Look at: ssh $HOST 'cd $DEST/deploy && docker compose logs --tail 50 team'" >&2
  exit 1
fi
echo "deploy: after:  $after"
if [ -n "$before" ]; then
  if [ "$(field "$before" instance)" != "$(field "$after" instance)" ] || [ "$(field "$after" last_event_id)" -lt "$(field "$before" last_event_id)" ]; then
    echo "deploy: THE ROOM IS NOT THE SAME DATABASE (instance or events changed). Members' bb will reload into it." >&2
    echo "        The room before the deploy is in $DEST/backups/predeploy-*.sqlite (newest); restore it as in README, «Восстановление»." >&2
    exit 1
  fi
fi
ssh "$HOST" "'$DEST/deploy/team-admin' status"
