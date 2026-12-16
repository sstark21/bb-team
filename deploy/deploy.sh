#!/usr/bin/env bash
# deploy.sh [host] — copy server/ and deploy/ to the host and (re)start the room.
# Never copies .env, data, backups or tunnel credentials; those live only on the host.
#
# The database stays in $DEST/data (outside the synced folders). The order keeps it safe:
#   1. tests; the host must have data/team.sqlite (a new room on purpose: TEAM_INIT=1)
#   2. sync the code, tag the image of the running container as bb-team/room:prev, build the new one
#   3. with the NEW image, read-only, while the old container still serves the room:
#      `team-admin stats` (before) and `team-admin backup --predeploy` (backups/predeploy-<time>.sqlite)
#   4. replace the container, wait until it is healthy, `stats` again (after)
#   5. after must be the same copy (instance id) with no events lost. Otherwise, and when the new
#      container does not come up, it is stopped and the way back (:prev, the predeploy copy) printed.
#   6. calls (profile "calls" in .env): LiveKit is pulled and started only now, after the room is
#      checked. Its failure (image, busy port, no LIVEKIT_NODE_IP) never stops the chat: a loud
#      warning and exit code 2 at the end.
set -euo pipefail
HOST="${1:-${TEAM_HOST:-projects}}"
DEST="${TEAM_DIR:-/srv/bb-team}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WAIT="${TEAM_DEPLOY_WAIT:-90}" # seconds for the new container to become healthy
IMAGE=bb-team/room
# One persistent connection (ControlMaster) shared by every ssh and rsync below, so sshd refusing
# new connections for a while (GH-15) is met once, not at every step. If the master dies, the next
# call opens a new connection (ControlMaster=auto) and can be refused again; the retries cover that.
# Short socket dir without spaces: unix socket paths are limited to ~100 bytes, and ssh options
# do not survive a space in the path.
CTL_DIR="$(mktemp -d /tmp/bbd.XXXXXX)"
trap 'ssh -o ControlPath="$CTL_DIR/c" -O exit x >/dev/null 2>&1 || true; rm -rf "$CTL_DIR"' EXIT
SSH=(ssh -o ConnectTimeout=10 -o ConnectionAttempts=10 -o ServerAliveInterval=15 -o BatchMode=yes
  -o ControlMaster=auto -o ControlPath="$CTL_DIR/c" -o ControlPersist=10m)
SSH_RETRIES="${TEAM_SSH_RETRIES:-6}" # extra tries on ssh exit 255 (no connection, or the connection dropped)
IN="cd '$DEST/deploy' &&"
COMPOSE="docker compose --env-file .env"
# admin commands from the image just built, in a one-off container with the same mounts
ADMIN_NEW="$COMPOSE run --rm --no-deps -T team bun server/src/admin.ts"
ADMIN_LIVE="$COMPOSE exec -T team bun server/src/admin.ts"
# reads deploy/.env on the host (COMPOSE_PROFILES, LIVEKIT_NODE_IP)
ENVV="./env-value"

die() { echo "deploy: $*" >&2; exit 1; }
# ssh exits 255 when it cannot connect, and also when the connection drops mid-command (then the
# command may have run and may still be running). remote() retries it, so use it only for steps
# that are safe to repeat; remote_once for the rest. Other exit codes are the command's own.
remote() {
  local n=0 rc=0
  while :; do
    "${SSH[@]}" "$HOST" "$1" && return 0 || rc=$?
    [ "$rc" = 255 ] && [ "$n" -lt "$SSH_RETRIES" ] || return "$rc"
    n=$((n + 1))
    echo "deploy: ssh to $HOST failed, retry $n/$SSH_RETRIES in $((n * 5))s" >&2
    sleep $((n * 5))
  done
}
# Open the shared connection, or check it is still open. Runs nothing on the host: safe to repeat.
connect() { remote true; }
# For steps that must not run twice: connect with retries, then run once. Exit 255 here means the
# connection dropped mid-command, and the command may have run.
remote_once() { connect || return $?; "${SSH[@]}" "$HOST" "$1"; }
# value of an exact key in "instance=… last_event_id=… messages=… members=…"
field() {
  local kv
  for kv in $1; do [ "${kv%%=*}" = "$2" ] && { echo "${kv#*=}"; return; }; done
}
valid_stats() { [[ "$1" =~ ^instance=[0-9a-f]+\ last_event_id=[0-9]+\ messages=[0-9]+\ members=[0-9]+$ ]]; }

# The server tests import plugin/lib/protocol.ts, which needs zod from plugin/node_modules.
(cd "$ROOT/plugin" && bun install --frozen-lockfile >/dev/null)
(cd "$ROOT/server" && bun install --frozen-lockfile >/dev/null)
# Tests on separate lines: in `a && b` a failing `a` does not stop a set -e script.
(cd "$ROOT/server" && bun test test >/dev/null)
(cd "$ROOT/plugin" && bun test lib >/dev/null)

# 1. A database must already be there. An ssh failure is not "no database".
has_db="$(remote "if [ -s '$DEST/data/team.sqlite' ]; then echo yes; else echo no; fi")" || die "cannot reach $HOST (ssh exit $?). Nothing changed."
if [ "$has_db" != yes ]; then
  [ "${TEAM_INIT:-}" = 1 ] || die "$HOST has no $DEST/data/team.sqlite, so the new container would start an empty room. Not deploying.
        Wrong host or TEAM_DIR? A new room on purpose: TEAM_INIT=1 $0 $HOST"
  echo "deploy: no database on $HOST yet, starting a new room (TEAM_INIT=1)"
fi

# 2. Code and the new image. The running container keeps its old image until step 4.
remote "mkdir -p '$DEST/data' '$DEST/backups' && chown -R 1000:1000 '$DEST/data' '$DEST/backups'"
connect || die "cannot reach $HOST. Nothing changed."
rsync -az --delete -e "${SSH[*]}" \
  --exclude 'node_modules' --exclude 'dist' --exclude 'data/' --exclude '.env' \
  --exclude 'tunnel/*.json' --exclude 'tunnel/config.yml' --exclude 'tunnel/cert.pem' \
  "$ROOT/server" "$ROOT/deploy" "$ROOT/.dockerignore" "$HOST:$DEST/"
connect || die "cannot reach $HOST. Nothing changed."
rsync -az --delete -e "${SSH[*]}" --exclude 'node_modules' --exclude 'dist' --exclude '.bb-plugin' "$ROOT/plugin" "$HOST:$DEST/"
# :prev is the image the running container was started from, not :local: after a deploy that
# stopped before step 4, :local is a build that never served the room.
prev="$(remote "$IN c=\$($COMPOSE ps -q team); if [ -n \"\$c\" ]; then docker tag \$(docker inspect -f '{{.Image}}' \$c) $IMAGE:prev && echo yes; elif docker image inspect $IMAGE:prev >/dev/null 2>&1; then echo yes; else echo no; fi")" || die "could not tag the running image as $IMAGE:prev. Nothing replaced."
remote "$IN { [ -f .env ] || cp .env.example .env; } && $COMPOSE build team"

# 3. Before: read by the new image, read-only, whatever version the running container is.
before=""
predeploy=""
if [ "$has_db" = yes ]; then
  before="$(remote "$IN timeout 120 $ADMIN_NEW stats")" || die "could not read the room before the deploy (exit $?). Not deploying; the running container is untouched."
  valid_stats "$before" || die "unexpected stats before the deploy: '$before'. Not deploying; the running container is untouched."
  predeploy="$(remote_once "$IN timeout 300 $ADMIN_NEW backup --predeploy" | head -1)" || die "the copy before the deploy failed. Not deploying; the running container is untouched."
  [[ "$predeploy" == /backups/predeploy-*.sqlite ]] || die "unexpected predeploy copy '$predeploy'. Not deploying; the running container is untouched."
  predeploy="$DEST/backups/${predeploy#/backups/}"
  echo "deploy: before: $before"
  echo "deploy: copy:   $predeploy"
fi

fail_after() {
  echo "deploy: $1" >&2
  remote "$IN $COMPOSE stop team" >&2 || echo "deploy: could not stop the new container either: ssh $HOST \"$IN $COMPOSE stop team\"" >&2
  echo "deploy: the new container is stopped, the room is down. The way back:" >&2
  if [ "$prev" = yes ]; then
    echo "  previous image: ssh $HOST \"docker tag $IMAGE:prev $IMAGE:local && $IN $COMPOSE up -d --no-build team\"" >&2
  else
    echo "  there was no previous image on $HOST (first deploy)" >&2
  fi
  if [ -n "$predeploy" ]; then echo "  if the database itself is wrong: restore $predeploy into $DEST/data/team.sqlite (README, «Восстановление»)" >&2; fi
  echo "  logs: ssh $HOST \"$IN $COMPOSE logs --tail 50 team\"" >&2
  exit 1
}

# 4. Replace the container and wait for its health check. Every profile of .env but "calls"
#    (the room, the tunnel): LiveKit comes in step 6, so its trouble cannot take the room down.
#    A LiveKit container already running is left as it is here.
remote_once "$IN COMPOSE_PROFILES=\"\$($ENVV profiles-without calls)\" $COMPOSE up -d --no-build" || fail_after "docker compose up failed."
health=""
deadline=$((SECONDS + WAIT))
while [ "$SECONDS" -lt "$deadline" ]; do
  health="$(SSH_RETRIES=0 remote "$IN docker inspect -f '{{.State.Health.Status}}' \$($COMPOSE ps -q team) 2>/dev/null" || true)"
  [ "$health" = healthy ] && break
  sleep 3
done
[ "$health" = healthy ] || fail_after "the new container is not healthy after ${WAIT}s (last: '${health:-no container}')."

# 5. After: the same room, nothing lost.
after="$(remote "$IN timeout 60 $ADMIN_LIVE stats")" || fail_after "could not read the room after the deploy."
valid_stats "$after" || fail_after "unexpected stats after the deploy: '$after'."
echo "deploy: after:  $after"
if [ -n "$before" ]; then
  if [ "$(field "$before" instance)" != "$(field "$after" instance)" ] || [ "$(field "$after" last_event_id)" -lt "$(field "$before" last_event_id)" ]; then
    fail_after "THE ROOM IS NOT THE SAME DATABASE: before $before, after $after. Members' bb would reload into it."
  fi
fi

# 6. Calls. From here on nothing stops the room.
calls_problem=""
if remote "$IN $ENVV has-profile calls"; then
  node_ip="$(remote "$IN $ENVV get LIVEKIT_NODE_IP")" || node_ip=""
  if [ -z "$node_ip" ]; then
    calls_problem="LIVEKIT_NODE_IP is empty in $DEST/deploy/.env: LiveKit would announce the container's address and no media would flow. LiveKit was not started or updated."
  elif ! remote "$IN $COMPOSE pull -q livekit"; then
    calls_problem="could not pull the LiveKit image. LiveKit was not started or updated."
  elif ! remote_once "$IN $COMPOSE up -d --no-build livekit"; then
    calls_problem="docker compose up livekit failed (a busy port 7881/7882?)."
  else
    sleep 5
    running="$(remote "$IN docker inspect -f '{{.State.Running}}' \$($COMPOSE ps -aq livekit) 2>/dev/null" || true)"
    [ "$running" = true ] || calls_problem="the LiveKit container is not running 5 s after the start."
  fi
  [ -z "$calls_problem" ] && echo "deploy: LiveKit is up"
else
  echo "deploy: calls: no \"calls\" in COMPOSE_PROFILES, LiveKit not started (calls are meet.jit.si links unless LIVEKIT_* is set)"
fi

remote "'$DEST/deploy/team-admin' status"
if [ -n "$calls_problem" ]; then
  {
    echo
    echo "deploy: !!! CALLS ARE BROKEN, THE CHAT IS UP !!!"
    echo "deploy: $calls_problem"
    echo "deploy: the room is deployed and checked; calls through LiveKit do not work until this is fixed."
    echo "deploy: logs: ssh $HOST \"$IN $COMPOSE logs --tail 50 livekit\""
    echo "deploy: after the fix: ssh $HOST \"$IN $COMPOSE up -d livekit\""
  } >&2
  exit 2
fi
