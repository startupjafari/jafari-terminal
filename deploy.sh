#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2329 # jq programs use $v on purpose; functions are called by name (<component>_up)
# deploy.sh — the one entry point of Jafari Terminal: run, stop, build, test,
# switch versions, seed demo data, and install / update the Team Server on a
# company machine. `./deploy.sh help` lists everything.
#
# Settings: the defaults below, then deploy.env next to this file (copy
# deploy.env.example), then the environment. Only DEPLOY_* variables.
# Demo data of every part lives in seed.json next to this file.
set -euo pipefail

ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"

# ── settings: deploy.env, then the environment (the environment wins) ──
__env_before="$(export -p | grep -E '^declare -x DEPLOY_[A-Z0-9_]+=' || true)"
if [ -f "$ROOT/deploy.env" ]; then
  # shellcheck disable=SC1091
  . "$ROOT/deploy.env"
fi
eval "$__env_before"
unset __env_before

# ── defaults: every value in one place ──
: "${DEPLOY_STATE_DIR:=.deploy}"            # local state: pids/ logs/ data/ state
: "${DEPLOY_NAME:=}"                         # suffix of container/volume names (a second instance)
: "${DEPLOY_SKIP_BUILD:=0}"                  # 1: never build before `up`
: "${DEPLOY_PORT_DESKTOP:=5174}"             # Vite dev server of the desktop app (Tauri devUrl)
: "${DEPLOY_PORT_TEAMS_ADMIN:=5181}"         # web admin on mocks (Vite)
: "${DEPLOY_PORT_TEAMS_SERVER:=18743}"       # stand: Team Server + built web admin
: "${DEPLOY_PORT_TEAMS_GATEWAY:=22700}"      # stand: SSH gateway
: "${DEPLOY_PORT_TEAMS_TARGETS:=22701}"      # stand: first of four OpenSSH targets (web, billing, app, legacy)
: "${DEPLOY_PORT_TEAMS_PG:=55532}"           # stand: PostgreSQL
: "${DEPLOY_TEAMS_DATA_DIR:=}"               # stand data (default ~/.local/share/jafari-teams-stand[-NAME])
: "${DEPLOY_TEAMS_AGENT_POLL_SECS:=10}"      # stand: how often agents ask the Team Server
: "${DEPLOY_HOST:=}"                         # ssh target of `server …`; `local` = this machine
: "${DEPLOY_TEAM_CHECKOUT:=jafari-terminal}" # server: the checkout, relative to the ssh user's home
: "${DEPLOY_TEAM_GIT_URL:=https://github.com/startupjafari/jafari-terminal}"
: "${DEPLOY_TEAM_DIR:=}"                     # server: settings, keys, backups (default ~/jafari-team)
: "${DEPLOY_TEAM_NAME:=}"                    # server install: the address people type (team.example.local)
: "${DEPLOY_TEAM_SPACE:=}"                   # server install: short space name, never changes
: "${DEPLOY_TEAM_DISPLAY_NAME:=}"            # server install: name for people (default: the space)
: "${DEPLOY_TEAM_OWNER_EMAIL:=}"             # server install: first owner
: "${DEPLOY_TEAM_OWNER_NAME:=}"              # server install: default: the login
: "${DEPLOY_TEAM_OWNER_LOGIN:=}"             # server install: default: the part before @
: "${DEPLOY_TEAM_IP:=}"                      # server install: default: first of `hostname -I`
: "${DEPLOY_PORT_TEAM_HTTPS:=}"              # server install: default 443
: "${DEPLOY_TEAM_FROM:=}"                    # server: build (from the checkout) | release (published files)
: "${DEPLOY_TEAM_RELEASE_URL:=}"             # server: mirror of the GitHub release downloads
: "${DEPLOY_TEAM_BACKUP_DIR:=}"              # server: default <DEPLOY_TEAM_DIR>/backups
: "${DEPLOY_TEAM_BACKUP_KEEP:=14}"           # server: days of backups kept
: "${DEPLOY_TEAM_CLOCK_MAX:=30}"             # server: seconds the clock may be off
: "${DEPLOY_TEAM_BUILD_CPUS:=}"              # server: CPU limit of the agent build container
: "${DEPLOY_SERVER_GIT:=1}"                  # server update: 0 skips the git step (used internally)

case "$DEPLOY_STATE_DIR" in /*) STATE_DIR="$DEPLOY_STATE_DIR" ;; *) STATE_DIR="$ROOT/$DEPLOY_STATE_DIR" ;; esac
SUFFIX="${DEPLOY_NAME:+-$DEPLOY_NAME}"
SEED_FILE="$ROOT/seed.json"
COMPONENTS=(desktop teams-admin teams cli)
DEFAULT_COMPONENT=desktop
DRY_RUN=0
FOLLOW=1
ASSUME_YES=0

# ── output ──
say() { echo "# $*"; }
warn() { echo "! $*" >&2; }
die() { echo "deploy.sh: $*" >&2; exit 1; }
usage_error() { echo "deploy.sh: $*" >&2; echo "See: ./deploy.sh help" >&2; exit 2; }
not_applicable() { echo "deploy.sh: $*" >&2; exit 2; }
# status line: name, state, address
row() { printf '%-26s %-9s %s\n' "$1" "$2" "$3"; }
run() { # a command, or only its text with --dry-run
  if [ "$DRY_RUN" = 1 ]; then printf 'dry-run:'; printf ' %q' "$@"; echo; else "$@"; fi
}
wait_for() { # <seconds> <command…>
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
confirm() { # <question> — yes with --yes
  local answer
  [ "$ASSUME_YES" = 1 ] && return 0
  [ -t 0 ] || die "$1 — not asked without a terminal: add --yes"
  printf '%s [y/N] ' "$1" >&2
  read -r answer
  case "$answer" in y | Y | yes | да) return 0 ;; *) return 1 ;; esac
}
need() { # <tool…>
  local t
  for t in "$@"; do command -v "$t" >/dev/null || die "needs $t (./deploy.sh doctor)"; done
}

# ── Node through nvm and .nvmrc ──
NODE_READY=0
use_node() {
  [ "$NODE_READY" = 1 ] && return 0
  local want
  want="$(tr -d ' \n' <"$ROOT/.nvmrc")"
  if [ "$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/')" != "$want" ]; then
    [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ] || die "Node $want is needed (.nvmrc) and nvm is not installed"
    set +u
    # shellcheck disable=SC1091
    . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null
    (cd "$ROOT" && nvm use >/dev/null) || { set -u; die "nvm has no Node $want: nvm install $want"; }
    nvm use "$want" >/dev/null
    set -u
  fi
  command -v pnpm >/dev/null || die "pnpm is not installed for Node $want (corepack enable, or npm i -g pnpm@$(sed -n 's/.*"pnpm@\([^"]*\)".*/\1/p' "$ROOT/package.json"))"
  if [ ! -f "$ROOT/node_modules/.modules.yaml" ] || [ "$ROOT/pnpm-lock.yaml" -nt "$ROOT/node_modules/.modules.yaml" ]; then
    say "pnpm install --frozen-lockfile"
    (cd "$ROOT" && pnpm install --frozen-lockfile >/dev/null)
  fi
  NODE_READY=1
}

# ── processes started by this script (pid files, process groups) ──
PIDS="$STATE_DIR/pids"
LOGS="$STATE_DIR/logs"
state_dirs() { mkdir -p "$PIDS" "$LOGS" "$STATE_DIR/data"; }
proc_alive() { # <name> <cmdline pattern> -> pid
  local pid
  pid="$(cat "$PIDS/$1.pid" 2>/dev/null)" || return 1
  [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q -- "$2" || return 1
  echo "$pid"
}
proc_spawn() { # <name> <command…>: in its own session, output to logs/<name>.log
  local name=$1
  shift
  if [ "$DRY_RUN" = 1 ]; then run "$@"; return 0; fi
  state_dirs
  (cd "$ROOT" && exec setsid nohup "$@" >>"$LOGS/$name.log" 2>&1 </dev/null) &
  echo $! >"$PIDS/$name.pid"
}
proc_kill() { # <name> <cmdline pattern>: the whole process group
  local pid
  if pid="$(proc_alive "$1" "$2")"; then
    run kill -TERM -- "-$pid" 2>/dev/null || run kill -TERM "$pid" 2>/dev/null || true
    [ "$DRY_RUN" = 1 ] || wait_for 15 sh -c "! kill -0 $pid 2>/dev/null" || kill -KILL -- "-$pid" 2>/dev/null || true
    say "stopped $1 (pid $pid)"
  fi
  [ "$DRY_RUN" = 1 ] || rm -f "$PIDS/$1.pid"
}

# ═════════════════════════ desktop ═════════════════════════
DESKTOP_PATTERN="tauri dev"
desktop_up() {
  local pid args=()
  if pid="$(proc_alive desktop "$DESKTOP_PATTERN")"; then say "desktop already runs (pid $pid)"; return 0; fi
  port_open "$DEPLOY_PORT_DESKTOP" && die "127.0.0.1:$DEPLOY_PORT_DESKTOP is taken (DEPLOY_PORT_DESKTOP)"
  [ "$DRY_RUN" = 1 ] || use_node
  if [ "$DEPLOY_PORT_DESKTOP" != 5174 ]; then
    args=(--config "{\"build\":{\"devUrl\":\"http://localhost:$DEPLOY_PORT_DESKTOP\",\"beforeDevCommand\":\"pnpm dev --port $DEPLOY_PORT_DESKTOP\"}}")
  fi
  say "desktop: Vite on $DEPLOY_PORT_DESKTOP + the Tauri window (first start compiles Rust: minutes)"
  proc_spawn desktop pnpm --filter @jafari-terminal/desktop tauri dev "${args[@]}"
  [ "$DRY_RUN" = 1 ] && return 0
  wait_for 600 port_open "$DEPLOY_PORT_DESKTOP" || { tail -20 "$LOGS/desktop.log"; die "Vite did not start (log: $LOGS/desktop.log)"; }
}
desktop_down() { proc_kill desktop "$DESKTOP_PATTERN"; }
desktop_status() { # -> 0 up, 1 down
  local pid
  if pid="$(proc_alive desktop "$DESKTOP_PATTERN")" && port_open "$DEPLOY_PORT_DESKTOP"; then
    row desktop up "http://127.0.0.1:$DEPLOY_PORT_DESKTOP + Tauri window (pid $pid)"
  elif [ -n "${pid:-}" ]; then
    row desktop failed "pid $pid, nothing on $DEPLOY_PORT_DESKTOP yet (log: $LOGS/desktop.log)"
    return 1
  else
    row desktop down "http://127.0.0.1:$DEPLOY_PORT_DESKTOP"
    return 3
  fi
}
desktop_build() {
  if [ "${1:-}" = --release ]; then
    shift
    use_node
    run "$ROOT/scripts/build-release.sh" "$@"
  else
    use_node
    run pnpm --filter @jafari-terminal/desktop tauri build --debug --no-bundle
  fi
}

# ═════════════════════════ cli ═════════════════════════
cli_build() {
  local profile=() dir=debug
  if [ "${1:-}" = --release ]; then profile=(--release); dir=release; fi
  run cargo build --locked "${profile[@]}" -p jafari-terminal-cli
  say "built: ${CARGO_TARGET_DIR:-$ROOT/target}/$dir/jafari"
}

# ═════════════════════════ teams-admin (mocks) ═════════════════════════
ADMIN_PATTERN="dev:mocked"
teams_admin_up() {
  local pid
  if pid="$(proc_alive teams-admin "$ADMIN_PATTERN")"; then say "teams-admin already runs (pid $pid)"; return 0; fi
  port_open "$DEPLOY_PORT_TEAMS_ADMIN" && die "127.0.0.1:$DEPLOY_PORT_TEAMS_ADMIN is taken (DEPLOY_PORT_TEAMS_ADMIN)"
  [ "$DRY_RUN" = 1 ] || use_node
  proc_spawn teams-admin pnpm --filter @jafari-terminal/team-admin dev:mocked --port "$DEPLOY_PORT_TEAMS_ADMIN"
  [ "$DRY_RUN" = 1 ] && return 0
  wait_for 120 port_open "$DEPLOY_PORT_TEAMS_ADMIN" || { tail -20 "$LOGS/teams-admin.log"; die "Vite did not start (log: $LOGS/teams-admin.log)"; }
}
teams_admin_down() { proc_kill teams-admin "$ADMIN_PATTERN"; }
teams_admin_accounts() { # the mock accounts, from seed.json
  jq -r '.teamAdmin.signIn // empty | "sign in: \(.email) / \(.password), TOTP \(.totp)"' "$SEED_FILE" 2>/dev/null || true
}
teams_admin_status() {
  local pid
  if pid="$(proc_alive teams-admin "$ADMIN_PATTERN")" && port_open "$DEPLOY_PORT_TEAMS_ADMIN"; then
    row teams-admin up "http://127.0.0.1:$DEPLOY_PORT_TEAMS_ADMIN (mock data; pid $pid)"
    local line
    line="$(teams_admin_accounts)"
    [ -z "$line" ] || row "" "" "$line"
  elif [ -n "${pid:-}" ]; then
    row teams-admin failed "pid $pid, nothing on $DEPLOY_PORT_TEAMS_ADMIN (log: $LOGS/teams-admin.log)"
    return 1
  else
    row teams-admin down "http://127.0.0.1:$DEPLOY_PORT_TEAMS_ADMIN"
    return 3
  fi
}
teams_admin_build() {
  use_node
  run pnpm --filter @jafari-terminal/team-admin build
}

# ═════════════════════════ teams: the manual-check stand ═════════════════════════
# PostgreSQL (container) -> jafari-team-server migrate / init / serve (host
# process, serving the built web admin) -> four OpenSSH targets (containers;
# three with jafari-team-agent, one agentless) -> jafari-team-gateway (host
# process, once seeded). Everything on 127.0.0.1, debug builds, test secrets.
# Its data sits with its Docker volumes (machine-wide), not in .deploy/.
E2E="$ROOT/tests/teams-e2e"
STAND="jafari-stand$SUFFIX"
TEAMS_DIR="${DEPLOY_TEAMS_DATA_DIR:-$HOME/.local/share/jafari-teams-stand$SUFFIX}"
T_RUN="$TEAMS_DIR/run"
T_LOGS="$TEAMS_DIR/logs"
LEDGER="$TEAMS_DIR/seed/ledger.json"
REPORT="$TEAMS_DIR/seed/report.txt"
URL="http://127.0.0.1:$DEPLOY_PORT_TEAMS_SERVER"
PG_NAME="$STAND-pg"
PG_VOLUME="$STAND-pgdata"
IMAGE=jafari-stand-sshd:latest
OPS_USER=ops
OPS_PASSWORD='Stand-ops-2026!' # the image's test login (tests/teams-e2e/stand/Dockerfile)
# The stand's machines: name:port offset:agent:password logins.
TARGETS=(web:0:yes:no billing:1:yes:no app:2:yes:no legacy:3:no:yes)

tj() { jq -r ".teams | $1" "$SEED_FILE"; } # <jq filter> over seed.json .teams
tjc() { jq -c ".teams | $1" "$SEED_FILE"; }
email_of() { echo "$1@$(tj .space.emailDomain)"; }
password_of() { tj .space.password | sed "s/{login}/$1/"; }
initial_of() { tj .space.initialPassword | sed "s/{login}/$1/"; }
owner_login() { tj '[.people[] | select(.role == "owner")][0].login'; }

target_port() { # <name>
  local t name off
  for t in "${TARGETS[@]}"; do
    IFS=: read -r name off _ _ <<<"$t"
    if [ "$name" = "$1" ]; then echo $((DEPLOY_PORT_TEAMS_TARGETS + off)); return 0; fi
  done
}
target_agent() { local t; for t in "${TARGETS[@]}"; do case "$t" in "$1":*:yes:*) return 0 ;; esac; done; return 1; }

teams_env() { # [create]: make the data dir and its secrets when they are not there yet
  STAND_PG_PASSWORD="" STAND_SECRET="" STAND_TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
  if [ "${1:-}" = create ]; then
    mkdir -p "$TEAMS_DIR" "$T_RUN" "$T_LOGS" "$TEAMS_DIR/browsers" "$TEAMS_DIR/keys" "$TEAMS_DIR/clients" \
      "$TEAMS_DIR/gateway" "$TEAMS_DIR/seed"
    chmod 700 "$TEAMS_DIR"
  fi
  if [ ! -f "$TEAMS_DIR/env" ] && [ "${1:-}" = create ]; then
    {
      echo "STAND_PG_PASSWORD=$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
      echo "STAND_SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
      echo "STAND_TARGET=${CARGO_TARGET_DIR:-$ROOT/target}"
    } >"$TEAMS_DIR/env"
    chmod 600 "$TEAMS_DIR/env"
  fi
  if [ -f "$TEAMS_DIR/env" ]; then
    # shellcheck disable=SC1091
    . "$TEAMS_DIR/env"
  fi
  TARGET="${CARGO_TARGET_DIR:-$STAND_TARGET}"
  SERVER_BIN="$TARGET/debug/jafari-team-server"
  AGENT_BIN="$TARGET/debug/jafari-team-agent"
  GATEWAY_BIN="$TARGET/debug/jafari-team-gateway"
  CLIENT_BIN="$TARGET/debug/examples/team_e2e"
  ADMIN_DIST="$ROOT/apps/team-admin/dist"
  export JAFARI_TEAM_LISTEN="127.0.0.1:$DEPLOY_PORT_TEAMS_SERVER"
  export JAFARI_TEAM_PUBLIC_URL="$URL"
  export JAFARI_TEAM_DATABASE_URL="postgres://postgres:$STAND_PG_PASSWORD@127.0.0.1:$DEPLOY_PORT_TEAMS_PG/jafari_team"
  export JAFARI_TEAM_SECRET="$STAND_SECRET"
  export JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS="$DEPLOY_TEAMS_AGENT_POLL_SECS"
  export JAFARI_TEAM_ADMIN_DIR="$ADMIN_DIST"
  export TEAMCTL_URL="$URL"
  [ ! -d "$TEAMS_DIR" ] || legacy_ledger
}

# The browser of each person (cookie, CSRF token, authenticator).
ctl_as() { # <login> <teamctl command…>
  local login=$1
  shift
  TEAMCTL_STATE="$TEAMS_DIR/browsers/$login.json" python3 -B "$E2E/teamctl.py" "$@"
}
api_as() { local login=$1; shift; ctl_as "$login" api "$@"; } # <login> <METHOD> <path> [json]
raw_as() { local login=$1; shift; ctl_as "$login" raw "$@" --cookie --header 'x-csrf-token:@csrf'; }
browser() { # <login>: a live browser session, signing in again when the old one ended
  if ! ctl_as "$1" api GET /api/v1/me >/dev/null 2>&1; then
    ctl_as "$1" again "$(email_of "$1")" "$(password_of "$1")" >/dev/null
  fi
}

# Host processes of the stand: pid files in its run/, checked against the binary.
tproc_pid() { # <name> <binary>
  local pid exe
  pid="$(cat "$T_RUN/$1.pid" 2>/dev/null)" || return 1
  [ -n "$pid" ] || return 1
  exe="$(readlink "/proc/$pid/exe" 2>/dev/null)" || return 1
  [ "${exe% (deleted)}" = "$(readlink -f "$2")" ] || [ "${exe% (deleted)}" = "$2" ] || return 1
  echo "$pid"
}
tproc_start() { # <name> <binary> [args…]
  local name=$1
  shift
  setsid nohup "$@" >>"$T_LOGS/$name.log" 2>&1 </dev/null &
  echo $! >"$T_RUN/$name.pid"
}
tproc_stop() { # <name> <binary>
  local pid
  if pid="$(tproc_pid "$1" "$2")"; then
    kill "$pid" 2>/dev/null || true
    wait_for 15 sh -c "! kill -0 $pid 2>/dev/null" || kill -9 "$pid" 2>/dev/null || true
    say "stopped $1 (pid $pid)"
  fi
  rm -f "$T_RUN/$1.pid"
}

teams_build_rust() {
  say "building debug binaries into $TARGET (server, agent, gateway, client core example)…"
  (cd "$ROOT" && export CARGO_TARGET_DIR="$TARGET" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" &&
    cargo build --quiet -p jafari-team-server -p jafari-team-agent -p jafari-team-gateway &&
    cargo build --quiet -p jafari-core --example team_e2e)
}
teams_build_admin() {
  say "building the web admin (apps/team-admin, production build)…"
  use_node
  (cd "$ROOT" && pnpm --filter @jafari-terminal/team-admin build >"$T_LOGS/admin-build.log" 2>&1) ||
    { tail -20 "$T_LOGS/admin-build.log"; die "the web admin did not build (log: $T_LOGS/admin-build.log)"; }
}
teams_build_image() {
  say "building the target image $IMAGE…"
  docker build -q -t "$IMAGE" --build-arg OPS_PASSWORD="$OPS_PASSWORD" "$E2E/stand" >/dev/null
}
teams_build() { teams_env create; teams_build_rust; teams_build_admin; teams_build_image; say "built; restart to use it: ./deploy.sh restart teams"; }
teams_ensure_built() {
  local bin missing=0
  for bin in "$SERVER_BIN" "$AGENT_BIN" "$GATEWAY_BIN" "$CLIENT_BIN"; do [ -x "$bin" ] || missing=1; done
  if [ "$DEPLOY_SKIP_BUILD" = 1 ]; then
    [ "$missing" = 0 ] && [ -f "$ADMIN_DIST/index.html" ] || die "DEPLOY_SKIP_BUILD=1, but binaries or apps/team-admin/dist are missing"
  else
    [ "$missing" = 0 ] || teams_build_rust
    [ -f "$ADMIN_DIST/index.html" ] || teams_build_admin
  fi
  docker image inspect "$IMAGE" >/dev/null 2>&1 || teams_build_image
}

ours() { [ "$(docker inspect -f '{{index .Config.Labels "jafari.stand"}}' "$1" 2>/dev/null)" = 1 ]; }
container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
pg_ready() { docker exec "$PG_NAME" pg_isready -q -h 127.0.0.1 -U postgres -d jafari_team; }
pg_up() {
  if docker container inspect "$PG_NAME" >/dev/null 2>&1; then
    ours "$PG_NAME" || die "container $PG_NAME exists and is not the stand's (no label jafari.stand=1)"
    container_running "$PG_NAME" || docker start "$PG_NAME" >/dev/null
  else
    docker run -d --name "$PG_NAME" --label jafari.stand=1 -p "127.0.0.1:$DEPLOY_PORT_TEAMS_PG:5432" \
      -v "$PG_VOLUME:/var/lib/postgresql/data" \
      -e POSTGRES_PASSWORD="$STAND_PG_PASSWORD" -e POSTGRES_DB=jafari_team postgres:16-alpine >/dev/null
  fi
  wait_for 90 pg_ready || die "PostgreSQL ($PG_NAME) did not start"
}
target_up() { # <name> <port> <agent> <passwords>
  local c="$STAND-$1" args
  if docker container inspect "$c" >/dev/null 2>&1; then
    ours "$c" || die "container $c exists and is not the stand's (no label jafari.stand=1)"
    container_running "$c" || docker start "$c" >/dev/null
  else
    args=(-d --name "$c" --network host --label jafari.stand=1
      -e SSH_PORT="$2" -e STAND_PASSWORDS="$4" -e STAND_MOTD="Jafari Teams stand: $1 (127.0.0.1:$2)"
      -v "$STAND-$1-ssh:/etc/ssh" -v "$STAND-$1-home:/home")
    if [ "$3" = yes ]; then
      args+=(-v "$STAND-$1-agent:/var/lib/jafari-team-agent" -v "$AGENT_BIN:/usr/bin/jafari-team-agent:ro")
    fi
    docker run "${args[@]}" "$IMAGE" >/dev/null
  fi
  wait_for 30 port_open "$2" || die "sshd of $c does not listen on 127.0.0.1:$2"
}
each_target() { # <function>: called with name port agent passwords
  local t name off agent passwords
  for t in "${TARGETS[@]}"; do
    IFS=: read -r name off agent passwords <<<"$t"
    "$1" "$name" $((DEPLOY_PORT_TEAMS_TARGETS + off)) "$agent" "$passwords"
  done
}
server_ready() { curl -fsS -o /dev/null "$URL/readyz"; }
teams_server_up() {
  if tproc_pid server "$SERVER_BIN" >/dev/null; then return 0; fi
  port_open "$DEPLOY_PORT_TEAMS_SERVER" && die "127.0.0.1:$DEPLOY_PORT_TEAMS_SERVER is taken by something else"
  # The database is not reachable for a moment after pg_isready on a first start.
  wait_for 30 "$SERVER_BIN" migrate || die "jafari-team-server migrate"
  if [ ! -f "$TEAMS_DIR/initialized" ]; then
    local owner
    owner="$(owner_login)"
    JAFARI_TEAM_INIT_OWNER_PASSWORD="$(initial_of "$owner")" "$SERVER_BIN" init \
      --space "$(tj .space.slug)" --name "$(tj .space.name)" --owner-email "$(email_of "$owner")" \
      --owner-login "$owner" --owner-name "$(tj "[.people[] | select(.login == \"$owner\")][0].name")" \
      >"$T_LOGS/init.log" 2>&1 || { cat "$T_LOGS/init.log"; die "jafari-team-server init"; }
    touch "$TEAMS_DIR/initialized"
  fi
  tproc_start server "$SERVER_BIN" serve
  wait_for 30 server_ready || { tail -20 "$T_LOGS/server.log"; die "jafari-team-server serve"; }
}
teams_gateway_up() {
  [ -f "$TEAMS_DIR/gateway/state/token" ] || return 0
  if tproc_pid gateway "$GATEWAY_BIN" >/dev/null; then return 0; fi
  port_open "$DEPLOY_PORT_TEAMS_GATEWAY" && die "127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY is taken by something else"
  JAFARI_GATEWAY_LOG=info,russh=warn tproc_start gateway "$GATEWAY_BIN" --config "$TEAMS_DIR/gateway/gateway.toml" run
  wait_for 20 port_open "$DEPLOY_PORT_TEAMS_GATEWAY" || { tail -20 "$T_LOGS/gateway.log"; die "the gateway does not listen"; }
}

teams_up() {
  need docker jq python3 curl
  if [ "$DRY_RUN" = 1 ]; then
    say "dry-run: would start $PG_NAME, jafari-team-server on $DEPLOY_PORT_TEAMS_SERVER, targets $STAND-* from $DEPLOY_PORT_TEAMS_TARGETS, the gateway on $DEPLOY_PORT_TEAMS_GATEWAY (data: $TEAMS_DIR)"
    return 0
  fi
  teams_env create
  teams_ensure_built
  pg_up
  teams_server_up
  each_target target_up
  teams_gateway_up
}

# down: the two host processes and the stand's containers (stopped, not
# removed: volumes and containers stay, `up` starts them again).
teams_down() {
  teams_env
  if [ "$DRY_RUN" = 1 ]; then say "dry-run: would stop the gateway, the Team Server and containers $STAND-*"; return 0; fi
  tproc_stop gateway "$GATEWAY_BIN"
  tproc_stop server "$SERVER_BIN"
  local t c
  for t in "${TARGETS[@]}" pg; do
    c="$STAND-${t%%:*}"
    if container_running "$c" && ours "$c"; then
      docker stop -t 10 "$c" >/dev/null && say "stopped container $c"
    fi
  done
  say "down; the data stays (docker volumes $STAND-*, $TEAMS_DIR)"
}

teams_reset() {
  teams_env
  [ -d "$TEAMS_DIR" ] || docker container inspect "$PG_NAME" >/dev/null 2>&1 || { say "no stand here ($TEAMS_DIR)"; return 0; }
  confirm "Wipe the whole Teams stand: containers $STAND-*, their volumes and $TEAMS_DIR?" || die "nothing changed"
  teams_down
  local t c
  for t in "${TARGETS[@]}" pg; do
    c="$STAND-${t%%:*}"
    if docker container inspect "$c" >/dev/null 2>&1 && ours "$c"; then docker rm -f "$c" >/dev/null && say "removed container $c"; fi
  done
  for t in "${TARGETS[@]}"; do
    c="$STAND-${t%%:*}"
    docker volume rm -f "$c-ssh" "$c-home" "$c-agent" >/dev/null 2>&1 || true
  done
  docker volume rm -f "$PG_VOLUME" >/dev/null 2>&1 || true
  case "$TEAMS_DIR" in "" | / | "$HOME" | "$HOME/") die "refusing to wipe $TEAMS_DIR" ;; esac
  rm -rf "$TEAMS_DIR"
  say "the stand is wiped; start a new one: ./deploy.sh up teams && ./deploy.sh seed teams"
}

TEAMS_FAILED=0
TEAMS_ANY=0
trow() { # <name> <up|down> <address>
  if [ "$2" = up ]; then row "$1" up "$3"; TEAMS_ANY=1; else row "$1" "$2" "$3"; TEAMS_FAILED=$((TEAMS_FAILED + 1)); fi
}
tcheck() { # <name> <address> <command…>
  local name=$1 addr=$2
  shift 2
  if "$@" >/dev/null 2>&1; then trow "$name" up "$addr"; else trow "$name" down "$addr"; fi
}
teams_status_target() { # name port agent passwords
  local c="$STAND-$1"
  target_ok() { docker exec "$c" test -f /run/sshd.pid && port_open "$2"; }
  tcheck "teams/target-$1" "127.0.0.1:$2 (container $c)" target_ok "$1" "$2"
  if [ "$3" = yes ] && [ -n "$(ledger_get ".agents // [] | index(\"$1\") // empty")" ]; then
    tcheck "teams/agent-$1" "jafari-team-agent status in $c" docker exec "$c" jafari-team-agent status
  fi
}
teams_status() { # -> 0 all up, 1 partly, 3 all down
  teams_env
  TEAMS_FAILED=0 TEAMS_ANY=0
  local pid seeded
  tcheck teams/postgres "127.0.0.1:$DEPLOY_PORT_TEAMS_PG (container $PG_NAME)" pg_ready
  if pid="$(tproc_pid server "$SERVER_BIN")" && server_ready; then
    trow teams/server up "$URL (pid $pid; web admin $URL/signin)"
  else
    trow teams/server down "$URL"
  fi
  each_target teams_status_target
  seeded="$(ledger_get '.complete // false')"
  if [ "$seeded" = true ]; then
    if pid="$(tproc_pid gateway "$GATEWAY_BIN")" && port_open "$DEPLOY_PORT_TEAMS_GATEWAY"; then
      trow teams/gateway up "127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY (pid $pid)"
    else
      trow teams/gateway down "127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY"
    fi
    row teams/seed seeded "$(grep -c '^OK' "$REPORT" 2>/dev/null || true) ok, $(grep -c '^FAILED' "$REPORT" 2>/dev/null || true) failed ($REPORT)"
    row "" "" "sign in: $(email_of "$(owner_login)") / $(password_of "$(owner_login)") + TOTP (./deploy.sh teams accounts)"
  else
    row teams/seed empty "./deploy.sh seed teams"
    if [ -f "$TEAMS_DIR/browsers/$(owner_login).json" ]; then
      row "" "" "sign in: $(email_of "$(owner_login)") / $(password_of "$(owner_login)") + TOTP (./deploy.sh teams totp $(owner_login))"
    elif [ -f "$TEAMS_DIR/initialized" ]; then
      row "" "" "sign in: $(email_of "$(owner_login)") / $(initial_of "$(owner_login)") (first sign-in: new password, TOTP)"
    fi
  fi
  [ "$TEAMS_FAILED" -eq 0 ] && return 0
  [ "$TEAMS_ANY" = 0 ] && return 3
  return 1
}

teams_logs() {
  teams_env
  local files=("$T_LOGS/server.log")
  [ -f "$T_LOGS/gateway.log" ] && files+=("$T_LOGS/gateway.log")
  if [ "$FOLLOW" = 1 ]; then tail -n 50 -F "${files[@]}"; else tail -n 200 "${files[@]}"; fi
}

# ── accounts and TOTP ──
totp_json() { python3 -B "$E2E/stand/standctl.py" totp "$TEAMS_DIR/browsers/$1.json" "$(email_of "$1")"; }
teams_totp() {
  teams_env
  local login=${1:-} j
  [ -n "$login" ] || usage_error "usage: ./deploy.sh teams totp <login>   ($(tj '[.people[].login] | join(", ")'))"
  [ -f "$TEAMS_DIR/browsers/$login.json" ] || die "$login has no authenticator on this stand (not seeded, or never signs in)"
  j="$(totp_json "$login")"
  echo "$(email_of "$login")  password: $(password_of "$login")"
  echo "TOTP code now: $(jq -r .code <<<"$j")  (good for $(jq -r .validForSecs <<<"$j") s; the next one: $(jq -r .next <<<"$j"))"
  echo "TOTP secret (Base32): $(jq -r .secret <<<"$j")"
  echo "otpauth://totp/$(tj .space.name | sed 's/ /%20/g'):$(email_of "$login")?secret=$(jq -r .secret <<<"$j")"
  echo "A code works once: after a sign-in wait for the next one."
}
teams_accounts() {
  teams_env
  local login role name state j code
  printf '%-26s %-9s %-24s %-8s %s\n' "E-MAIL" "ROLE" "PASSWORD" "TOTP" "NAME"
  while IFS=$'\t' read -r login role name state; do
    code=-
    if [ -f "$TEAMS_DIR/browsers/$login.json" ] && j="$(totp_json "$login" 2>/dev/null)"; then code="$(jq -r .code <<<"$j")"; fi
    case "$state" in
      invited) printf '%-26s %-9s %-24s %-8s %s\n' "$(email_of "$login")" "$role" "$(initial_of "$login")" - "$name (never signed in)" ;;
      deactivated) printf '%-26s %-9s %-24s %-8s %s\n' "$(email_of "$login")" "$role" - - "$name (deactivated)" ;;
      *) printf '%-26s %-9s %-24s %-8s %s\n' "$(email_of "$login")" "$role" "$(password_of "$login")" "$code" "$name" ;;
    esac
  done < <(tj '.people[] | [.login, .role, .name, .state] | @tsv')
  echo
  echo "TOTP codes change every 30 s and work once; secrets: ./deploy.sh teams totp <login>"
  echo "Personal login of the agentless target (127.0.0.1:$(target_port legacy)): $OPS_USER / $OPS_PASSWORD (sudo with the same password)"
}

# ── the seed ledger: what `seed teams` created (unseed removes exactly that) ──
ledger_get() { [ -f "$LEDGER" ] && jq -r "$1" "$LEDGER" 2>/dev/null || true; }
ledger_set() { # <jq assignment using $v> <value>
  local tmp
  [ -f "$LEDGER" ] || echo '{}' >"$LEDGER"
  tmp="$(mktemp)"
  jq --arg v "$2" "$1" "$LEDGER" >"$tmp" && mv "$tmp" "$LEDGER"
}
# A stand seeded before deploy.sh kept its ids in seed.json of its data dir:
# the same facts, turned into the ledger once.
legacy_ledger() {
  local old="$TEAMS_DIR/seed.json"
  [ -f "$old" ] && [ ! -f "$LEDGER" ] || return 0
  mkdir -p "$TEAMS_DIR/seed"
  jq --argjson complete "$([ -f "$TEAMS_DIR/seeded" ] && echo true || echo false)" '
    def pick(p): to_entries | map(select(.key | startswith(p))) | map({key: (.key | ltrimstr(p) | ascii_downcase), value}) | from_entries;
    {owner: .member_owner,
     members: (pick("member_") | del(.owner)),
     groups: pick("group_"), servers: pick("server_"), policies: pick("policy_"),
     gateway: .gateway, hostCa: .hostCa, requests: [.request_alice // empty],
     agents: ["web", "billing", "app"], bypass: "web", fourEyes: true, breakGlassByLabel: true,
     complete: $complete, from: "stand.sh"}' "$old" >"$LEDGER"
  # The old files stay where they are (a checkout without deploy.sh still reads them).
  [ ! -f "$TEAMS_DIR/seed-report.txt" ] || cp "$TEAMS_DIR/seed-report.txt" "$REPORT"
  say "the stand was seeded by the old stand.sh: its ids are now in $LEDGER"
}

ok() { echo "OK      $*" | tee -a "$REPORT"; }
failed() { echo "FAILED  $*" | tee -a "$REPORT"; }
must() { # <what> <command…>
  local what=$1
  shift
  if "$@" >>"$T_LOGS/seed.log" 2>&1; then ok "$what"; else failed "$what"; die "seeding cannot continue: $what (log: $T_LOGS/seed.log)"; fi
}
item() { # <what> <command…>
  local what=$1
  shift
  if "$@" >>"$T_LOGS/seed.log" 2>&1; then ok "$what"; else failed "$what"; fi
}
valid_id() { [ -n "$1" ] && [ "$1" != null ]; }
api_is() { local login=$1 test=$2; shift 2; api_as "$login" "$@" | jq -e "$test"; } # <login> <jq test> <METHOD> <path> [json]
jq_is() { jq -e "$1" <<<"$2"; }
id_of() { ledger_get ".$1[\"$2\"] // empty"; } # <members|groups|servers|policies> <key>
member_id() { if [ "$1" = "$(owner_login)" ]; then ledger_get '.owner // empty'; else id_of members "$1"; fi; }
server_name() { tj ".servers[] | select(.key == \"$1\") | .name"; }

# The Terminal client core: one long-lived process per signed-in person.
client_start() { # <login> <device name>
  mkdir -p "$TEAMS_DIR/clients/$1"
  coproc CLIENT { exec env HOSTNAME="$2" "$CLIENT_BIN" "$TEAMS_DIR/clients/$1" "$URL" 2>>"$T_LOGS/client-$1.log"; }
  client_read ready 20
}
client_send() { echo "$*" >&"${CLIENT[1]}"; }
client_read() { # <event> <timeout secs> -> $ANSWER
  local line
  ANSWER=""
  while IFS= read -r -t "$2" line <&"${CLIENT[0]}"; do
    if [ "$(jq -r '.event' <<<"$line" 2>/dev/null)" = "$1" ]; then
      ANSWER=$line
      return 0
    fi
  done
  return 1
}
client_ask() { local timeout=$1; shift; client_send "$*"; client_read "$1" "$timeout" || ANSWER='{}'; }
# shellcheck disable=SC2153 # CLIENT_PID comes with coproc CLIENT
client_stop() { client_send quit || true; wait "$CLIENT_PID" 2>/dev/null || true; }
client_login() { # <login> <device name>: a Terminal sign-in approved in that person's browser
  client_start "$1" "$2" || return 1
  client_send login
  client_read login 30 || return 1
  ctl_as "$1" approve "$(email_of "$1")" "$(password_of "$1")" "$(password_of "$1")" \
    "$(jq -r '.verificationUrl' <<<"$ANSWER")" "$(jq -r '.userCode' <<<"$ANSWER")" || return 1
  client_read signedIn 60 || return 1
  [ "$(jq -r '.status.state' <<<"$ANSWER")" = signedIn ]
}
client_ran() { [ "$(jq -r '.ok' <<<"$ANSWER")" = true ] || { echo "client said: $ANSWER"; return 1; }; }

known_hosts() {
  local ca t name off
  ca="$(ledger_get .hostCa)"
  {
    printf '@cert-authority [127.0.0.1]:%s %s\n' "$DEPLOY_PORT_TEAMS_GATEWAY" "$ca"
    for t in "${TARGETS[@]}"; do
      IFS=: read -r name off _ _ <<<"$t"
      printf '@cert-authority [127.0.0.1]:%s %s\n' $((DEPLOY_PORT_TEAMS_TARGETS + off)) "$ca"
    done
  } >"$TEAMS_DIR/keys/known_hosts"
}
# An interactive, recorded session through the gateway with plain OpenSSH
# (the person's certificate as a Terminal gets it) on a 100x30 terminal,
# typed like a person types, so the recording is worth watching.
ROUND="" # seed round (ledger .round): a person who comes back registers devices under new names
round_suffix() { [ "${ROUND:-1}" -le 1 ] || echo "-$ROUND"; }
recorded_session() { # <login> <os user> <server name> <line>…
  local login=$1 user=$2 server=$3
  shift 3
  known_hosts
  TEAMCTL_STATE="$TEAMS_DIR/browsers/$login.json" python3 -B "$E2E/stand/standctl.py" cert \
    "$(email_of "$login")" "$(password_of "$login")" "$TEAMS_DIR/keys/$login-openssh" "$login-openssh$(round_suffix)" >/dev/null
  # The gateway takes the certificate as the first step and then asks for a one-time
  # ticket (keyboard-interactive); plain ssh shows the prompt, the ticket is typed into it.
  local ticket
  ticket="$(python3 -B "$E2E/stand/standctl.py" ticket "$TEAMS_DIR/keys/$login-openssh" "$server" "$user")" || return 1
  printf '%s\n' "$@" | STANDCTL_SECRET="$ticket" python3 -B "$E2E/stand/standctl.py" typed 100 30 \
    ssh -F /dev/null -i "$TEAMS_DIR/keys/$login-openssh/id_ed25519" \
    -o CertificateFile="$TEAMS_DIR/keys/$login-openssh/id_ed25519-cert.pub" -o IdentitiesOnly=yes \
    -o PreferredAuthentications=publickey,keyboard-interactive -o PasswordAuthentication=no \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$TEAMS_DIR/keys/known_hosts" -o ConnectTimeout=10 \
    -o LogLevel=ERROR -p "$DEPLOY_PORT_TEAMS_GATEWAY" -l "$user%$server" 127.0.0.1
}
plain_key_login() { # <target> <os user>: a login around the team (a plain key)
  ssh -F /dev/null -i "$TEAMS_DIR/keys/legacy_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -p "$(target_port "$1")" "$2@127.0.0.1" 'sleep 3; true'
}

# ── seed: one step per section of seed.json .teams ──
member_lookup() { # <login> -> id of an existing member with that login
  api_as "$(owner_login)" GET "/api/v1/admin/members?limit=500" |
    jq -r --arg l "$1" '(.items? // .)[] | select(.login == $l) | .id' | head -n 1
}
person_signin() { # <login>: first sign-in in a fresh browser (password change, TOTP enrolment)
  rm -f "$TEAMS_DIR/browsers/$1.json"
  ctl_as "$1" signin "$(email_of "$1")" "$(initial_of "$1")" "$(password_of "$1")"
}
seed_people() {
  local owner login role name state id retired
  owner="$(owner_login)"
  if [ -f "$TEAMS_DIR/browsers/$owner.json" ] && browser "$owner" 2>/dev/null; then
    ok "$owner: signed in (set up before)"
  else
    must "$owner: first sign-in (password change, TOTP enrolment)" person_signin "$owner"
  fi
  ledger_set '.owner = $v' "$(api_as "$owner" GET /api/v1/me | jq -r '.member.id')"
  while IFS=$'\t' read -r login role name state; do
    [ "$login" != "$owner" ] || continue
    retired="$(ledger_get ".retired[\"$login\"] // empty")"
    if [ -n "$retired" ]; then
      # Removed by an earlier unseed: the same person comes back.
      id="$retired"
      api_as "$owner" PATCH "/api/v1/admin/members/$id" '{"active":true}' >>"$T_LOGS/seed.log" 2>&1 || true
      must "member $login ($role): back, new initial password" api_as "$owner" POST "/api/v1/admin/members/$id/reset-credentials" \
        "$(jq -nc --arg p "$(initial_of "$login")" '{initialPassword:$p,resetTotp:true}')"
      ledger_set "del(.retired[\"$login\"])" ""
    else
      if [ -n "$(member_lookup "$login")" ]; then
        failed "member $login: the login exists and was not made by seed (left as it is)"
        continue
      fi
      id="$(api_as "$owner" POST /api/v1/admin/members "$(jq -nc --arg l "$login" --arg e "$(email_of "$login")" \
        --arg n "$name" --arg r "$role" --arg p "$(initial_of "$login")" \
        '{login:$l,email:$e,displayName:$n,role:$r,initialPassword:$p}')" | jq -r '.id')"
      must "member $login ($role, $state)" valid_id "$id"
    fi
    ledger_set ".members[\"$login\"] = \$v" "$id"
    case "$state" in
      active) must "$login: first sign-in (password change, TOTP enrolment)" person_signin "$login" ;;
      deactivated) item "$login: deactivated (left the company)" api_is "$owner" '.active == false' \
        PATCH "/api/v1/admin/members/$id" '{"active":false}' ;;
    esac
  done < <(tj '.people[] | [.login, .role, .name, .state] | @tsv')
}
seed_groups() {
  local key name id
  while IFS=$'\t' read -r key name; do
    id="$(api_as "$(owner_login)" POST /api/v1/admin/groups "$(jq -nc --arg n "$name" '{name:$n,principal:null}')" | jq -r '.id')"
    must "group $name" valid_id "$id"
    ledger_set ".groups[\"$key\"] = \$v" "$id"
  done < <(tj '.groups[] | [.key, .name] | @tsv')
}
seed_servers() {
  local s key name target host port group gid body id owner
  owner="$(owner_login)"
  while IFS= read -r s; do
    key="$(jq -r .key <<<"$s")" name="$(jq -r .name <<<"$s")" target="$(jq -r '.target // empty' <<<"$s")"
    if [ -n "$target" ]; then host=127.0.0.1 port="$(target_port "$target")"; else host="$(jq -r .host <<<"$s")" port="$(jq -r .port <<<"$s")"; fi
    group="$(jq -r '.group // empty' <<<"$s")" gid=null
    [ -z "$group" ] || gid="\"$(id_of groups "$group")\""
    body="$(jq -c --arg h "$host" --argjson p "$port" --argjson g "$gid" \
      '{name,host:$h,port:$p,environment,groupId:$g,osUsers,notes:(.notes // "")}' <<<"$s")"
    id="$(api_as "$owner" POST /api/v1/admin/servers "$body" | jq -r '.id' || true)"
    if [ -n "$target" ]; then must "server $name ($host:$port, target $target)" valid_id "$id"; else item "server $name ($host:$port, no agent yet)" valid_id "$id"; fi
    valid_id "$id" || continue
    ledger_set ".servers[\"$key\"] = \$v" "$id"
    if [ "$(jq -r '.gateway // empty' <<<"$s")" != "" ]; then
      item "$name: access $(jq -r .gateway.access <<<"$s"), recorded $(jq -r .gateway.recordSessions <<<"$s"), SFTP $(jq -r .gateway.allowSftp <<<"$s")" \
        api_is "$owner" ".settings.access == \"$(jq -r .gateway.access <<<"$s")\"" \
        PUT "/api/v1/admin/servers/$id/gateway" "$(jq -c .gateway <<<"$s")"
    fi
  done < <(tjc '.servers[]')
}
policy_body() { # <policy json from seed.json> -> API body
  local p=$1 members groups approvers
  members="$(jq -r '.members[]' <<<"$p" | while read -r l; do member_id "$l"; done | jq -R . | jq -sc .)"
  groups="$(jq -r '.groups[]' <<<"$p" | while read -r g; do id_of groups "$g"; done | jq -R . | jq -sc .)"
  approvers="$(jq -r '.approval.approvers // [] | .[]' <<<"$p" | while read -r l; do member_id "$l"; done | jq -R . | jq -sc .)"
  jq -c --argjson m "$members" --argjson g "$groups" --argjson a "$approvers" '
    {name, subjects: {memberIds: $m, roles, idpGroups: []}, environments, groupIds: $g, ttlSecs,
     permitPortForwarding: .portForwarding, permitAgentForwarding: .agentForwarding, sourceAddresses: [], enabled}
    + (if .approval then {requiresApproval: true, approverMemberIds: $a, maxRequestSecs: .approval.maxRequestSecs} else {} end)' <<<"$p"
}
seed_policies() {
  local p id
  while IFS= read -r p; do
    id="$(api_as "$(owner_login)" POST /api/v1/admin/policies "$(policy_body "$p")" | jq -r '.id')"
    must "policy $(jq -r .name <<<"$p")" valid_id "$id"
    ledger_set ".policies[\"$(jq -r .key <<<"$p")\"] = \$v" "$id"
  done < <(tjc '.policies[]')
}
seed_gateway() {
  local owner id enroll
  owner="$(owner_login)"
  id="$(api_as "$owner" POST /api/v1/admin/gateways "$(tjc .gateway | jq -c --arg a "127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY" \
    '{name, address: $a, egressAddresses}')" | jq -r '.id')"
  must "gateway $(tj .gateway.name) (127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY)" valid_id "$id"
  ledger_set '.gateway = $v' "$id"
  rm -rf "$TEAMS_DIR/gateway"
  mkdir -p "$TEAMS_DIR/gateway"
  cat >"$TEAMS_DIR/gateway/gateway.toml" <<TOML
listen = "127.0.0.1:$DEPLOY_PORT_TEAMS_GATEWAY"
state_dir = "$TEAMS_DIR/gateway/state"
insecure_http = true
TOML
  enroll="$(api_as "$owner" POST "/api/v1/admin/gateways/$id/enroll" '{}')"
  gateway_enroll() { jq -r '.token' <<<"$enroll" | "$GATEWAY_BIN" --config "$TEAMS_DIR/gateway/gateway.toml" enroll --server "$URL" --token-file -; }
  must "jafari-team-gateway enroll" gateway_enroll
  teams_gateway_up
  gateway_seen() { [ "$(api_as "$owner" GET "/api/v1/admin/gateways/$id" | jq -r '"\(.enrolled) \(.hostCertificate)"')" = "true true" ]; }
  must "gateway running: enrolled, host certificate" wait_for 30 gateway_seen
  ledger_set '.hostCa = $v' "$(api_as "$owner" GET /api/v1/admin/cas | jq -r '[.[] | select(.kind=="host" and .active)][0].publicKey')"
}
seed_agents() {
  local owner key target c sid token
  owner="$(owner_login)"
  while IFS=$'\t' read -r key target; do
    target_agent "$target" || continue
    c="$STAND-$target" sid="$(id_of servers "$key")"
    token="$(api_as "$owner" POST "/api/v1/admin/servers/$sid/enroll" '{}' | jq -r '.token')"
    # The token on standard input into a root-only file, never on a command
    # line; plain http to a loopback address needs the agent's test-only flag.
    printf '%s\n' "$token" | docker exec -i "$c" sh -c 'umask 077 && cat >/root/enroll-token'
    must "agent on $target: enrolled" docker exec "$c" sh -c \
      "jafari-team-agent enroll --server $URL --token-file /root/enroll-token --insecure-http && rm -f /root/enroll-token"
    ledger_set '.agents = ((.agents // []) + [$v] | unique)' "$target"
    applied() {
      docker exec "$c" test -s /etc/ssh/ssh_host_ed25519_key-cert.pub &&
        docker exec "$c" sh -c 'test -n "$(ls -A /etc/ssh/jafari-team/principals 2>/dev/null)"' &&
        docker exec "$c" sshd -T | grep -qi '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub' &&
        [ "$(api_as "$owner" GET "/api/v1/admin/servers/$sid" | jq -r '"\(.agent.enrolled) \(.agent.hostCertificate)"')" = "true true" ]
    }
    must "agent on $target: bundle applied, seen by the Team Server" wait_for 60 applied
  done < <(tj '.servers[] | select(.target) | [.key, .target] | @tsv')
  while IFS=$'\t' read -r key target; do
    c="$STAND-$target"
    gw_only() { docker exec "$c" sh -c 'cat /etc/ssh/jafari-team/principals/* | grep -q "^gw-" && ! cat /etc/ssh/jafari-team/principals/* | grep -q "^env-"'; }
    item "$(server_name "$key") accepts only the gateway's principal (no direct way in)" wait_for 60 gw_only
  done < <(tj '.servers[] | select(.target and .gateway.access == "gateway") | [.key, .target] | @tsv')
}

SERIAL=""
terminal_step() { # <person> <step json>
  local person=$1 s=$2 what label sid request by live held
  what="$(jq -r .do <<<"$s")" label="$(jq -r '.label // empty' <<<"$s")"
  case "$what" in
    catalog)
      client_ask 30 servers
      jq -c '{catalog: [.servers[].name]}' <<<"$ANSWER" >>"$T_LOGS/seed.log" 2>&1 || true
      item "$label" jq_is "[.servers[].name] | sort == $(jq -c '.expect | sort' <<<"$s")" "$ANSWER"
      ;;
    connect)
      sid="$(id_of servers "$(jq -r .server <<<"$s")")"
      # A little longer than one command: the agent ties the log line to a live sshd process.
      client_ask 90 connect "$sid" "$(jq -r .user <<<"$s")" "$(jq -r .command <<<"$s")"
      if [ "$(jq -r '.gateway // false' <<<"$s")" = true ]; then
        item "$label" jq_is ".ok and .gateway == \"$(tj .gateway.name)\" and .recorded" "$ANSWER"
      else
        item "$label" client_ran
      fi
      ;;
    request)
      client_ask 30 request "$(jq -r .environment <<<"$s")" "$(jq -r .secs <<<"$s")" "$(jq -r .reason <<<"$s")"
      request="$(jq -r '.request.id' <<<"$ANSWER")"
      item "$label" valid_id "$request"
      valid_id "$request" || return 0
      ledger_set '.requests = ((.requests // []) + [$v])' "$request"
      if [ "$(jq -r '.decide // empty' <<<"$s")" != "" ]; then
        by="$(jq -r .decide.by <<<"$s")"
        browser "$by"
        item "$label: decided by $by" api_is "$by" ".status == \"$(jq -r 'if .decide.approve then "approved" else "denied" end' <<<"$s")\"" \
          POST "/api/v1/access/requests/$request/decide" "$(jq -c '.decide | {approve, comment}' <<<"$s")"
      fi
      ;;
    renew) client_ask 60 renew ;;
    gatewayRoute)
      sid="$(id_of servers "$(jq -r .server <<<"$s")")"
      client_ask 30 servers
      item "$label" jq_is "[.servers[] | select(.id == \"$sid\")][0] | .access == \"gateway\" and .recorded" "$ANSWER"
      ;;
    holdAndTerminate)
      sid="$(id_of servers "$(jq -r .server <<<"$s")")" by="$(jq -r .by <<<"$s")"
      client_ask 60 hold "$sid" "$(jq -r .user <<<"$s")" "$(jq -r .command <<<"$s")"
      if [ "$(jq -r '.ok' <<<"$ANSWER")" = true ]; then
        held="$(jq -r '.session' <<<"$ANSWER")"
        browser "$by"
        live_one() { live="$(api_as "$by" GET "/api/v1/admin/gateway-sessions?status=live" | jq -r '.items[0].id // empty')"; [ -n "$live" ]; }
        if wait_for 20 live_one && live_one; then
          api_as "$by" POST "/api/v1/admin/gateway-sessions/$live/terminate" "$(jq -nc --arg r "$(jq -r .reason <<<"$s")" '{reason:$r}')" \
            >>"$T_LOGS/seed.log" 2>&1 || true
          ended() { [ "$(api_as "$by" GET "/api/v1/admin/gateway-sessions/$live" | jq -r '.status')" = terminated ]; }
          item "$label" wait_for 30 ended
        else
          failed "$label (no live session seen)"
        fi
        client_ask 10 close "$held"
      else
        failed "$label (hold: $ANSWER)"
      fi
      ;;
    revokeCertificate) ;; # after the client stops (terminal_person)
    *) failed "unknown step «$what» in seed.json .teams.terminal" ;;
  esac
}
terminal_person() { # <block json>
  local b=$1 person device s
  person="$(jq -r .person <<<"$b")" device="$(jq -r .device <<<"$b")"
  must "$person signs in with the Terminal client core (device $device)" client_login "$person" "$device"
  SERIAL="$(jq -r '.status.certificate.serial' <<<"$ANSWER")"
  while IFS= read -r s; do terminal_step "$person" "$s"; done < <(jq -c '.steps[]' <<<"$b")
  client_ask 30 flush
  client_stop
  while IFS= read -r s; do
    local by
    by="$(jq -r .by <<<"$s")"
    browser "$by"
    item "$(jq -r .label <<<"$s") (serial $SERIAL)" api_is "$by" '.krlVersion >= 1' POST /api/v1/admin/revocations \
      "$(jq -nc --arg s "$SERIAL" --arg r "$(jq -r .reason <<<"$s")" '{kind:"certificate",target:$s,reason:$r}')"
  done < <(jq -c '.steps[] | select(.do == "revokeCertificate")' <<<"$b")
}
seed_terminal() {
  local b
  while IFS= read -r b; do terminal_person "$b"; done < <(tjc '.terminal[]')
}
seed_interactive() {
  local s want
  while IFS= read -r s; do
    session_of() { local lines=(); mapfile -t lines < <(jq -r '.lines[]' <<<"$s"); recorded_session "$(jq -r .person <<<"$s")" "$(jq -r .user <<<"$s")" "$(jq -r .server <<<"$s")" "${lines[@]}" >/dev/null; }
    item "$(jq -r .label <<<"$s")" session_of
  done < <(tjc '.interactiveSessions[]')
  want="$(tj '([.terminal[].steps[] | select(.do == "connect" and .gateway)] | length) + (.interactiveSessions | length)')"
  recorded() { [ "$(api_as "$(owner_login)" GET "/api/v1/admin/recordings?limit=50" | jq -r '[.items[] | select(.status != "live" and .recorded)] | length')" -ge "$want" ]; }
  item "at least $want finished recordings on the Team Server" wait_for 30 recorded
}
seed_requests() {
  local r person id by
  while IFS= read -r r; do
    person="$(jq -r .person <<<"$r")"
    browser "$person"
    id="$(api_as "$person" POST /api/v1/access/requests "$(jq -c --arg g "$(id_of groups "$(jq -r '.group // empty' <<<"$r")")" \
      '{environment: (.environment // null), groupId: (if .group then $g else null end), durationSecs: .secs, reason}' <<<"$r")" | jq -r '.id' || true)"
    item "$(jq -r .label <<<"$r"): filed" valid_id "$id"
    valid_id "$id" || continue
    ledger_set '.requests = ((.requests // []) + [$v])' "$id"
    if [ "$(jq -r '.decide // empty' <<<"$r")" != "" ]; then
      by="$(jq -r .decide.by <<<"$r")"
      browser "$by"
      item "$(jq -r .label <<<"$r"): decided by $by" api_is "$by" ".status == \"$(jq -r 'if .decide.approve then "approved" else "denied" end' <<<"$r")\"" \
        POST "/api/v1/access/requests/$id/decide" "$(jq -c '.decide | {approve, comment}' <<<"$r")"
    elif [ "$(jq -r '.cancel // false' <<<"$r")" = true ]; then
      item "$(jq -r .label <<<"$r"): cancelled" api_is "$person" '.status == "cancelled"' POST "/api/v1/access/requests/$id/cancel" '{}'
    fi
  done < <(tjc '.accessRequests[]')
}
seed_security() {
  local owner target user c sid put cert b id
  owner="$(owner_login)"
  known_hosts
  # A login that goes around the team: a plain key in authorized_keys.
  target="$(tj ".servers[] | select(.key == \"$(tj .bypassLogin.server)\") | .target")" user="$(tj .bypassLogin.user)"
  c="$STAND-$target"
  rm -f "$TEAMS_DIR/keys/legacy_key" "$TEAMS_DIR/keys/legacy_key.pub"
  ssh-keygen -q -t ed25519 -N '' -C stand-plain-key -f "$TEAMS_DIR/keys/legacy_key"
  docker exec -i "$c" sh -c "install -d -o $user -g $user -m 700 /home/$user/.ssh &&
    cat >/home/$user/.ssh/authorized_keys && chown $user:$user /home/$user/.ssh/authorized_keys &&
    chmod 600 /home/$user/.ssh/authorized_keys" <"$TEAMS_DIR/keys/legacy_key.pub"
  ledger_set '.bypass = $v' "$target"
  plain_key_login "$target" "$user" >>"$T_LOGS/seed.log" 2>&1 || true
  bypass() { [ "$(api_as "$owner" GET "/api/v1/admin/audit?limit=20&kind=sshd.accepted.bypass" | jq -r '.items | length')" -ge 1 ]; }
  item "$(tj .bypassLogin.label)" wait_for 40 bypass

  # Break-glass certificates.
  sid="$(id_of servers "$(tj .breakGlass.server)")"
  target="$(tj ".servers[] | select(.key == \"$(tj .breakGlass.server)\") | .target")" c="$STAND-$target"
  put="$(api_as "$owner" GET "/api/v1/admin/servers/$sid" | jq -c --argjson u "$(tjc .breakGlass.users)" \
    '{name,host,port,environment,groupId,osUsers,notes,breakGlassUsers:$u,enforceCertificatesOnly:(.enforceCertificatesOnly // false)}')"
  item "$(server_name "$(tj .breakGlass.server)") accepts break-glass certificates for $(tj '.breakGlass.users | join(", ")')" \
    api_is "$owner" ".breakGlassUsers == $(tjc .breakGlass.users)" PUT "/api/v1/admin/servers/$sid" "$put"
  while IFS= read -r b; do
    local label key
    label="$(jq -r .label <<<"$b")" key="$TEAMS_DIR/keys/breakglass-$label"
    rm -f "$key" "$key.pub"
    ssh-keygen -q -t ed25519 -N '' -C "break-glass-$label" -f "$key"
    cert="$(api_as "$owner" POST /api/v1/admin/break-glass "$(jq -c --arg k "$(cat "$key.pub")" \
      '{publicKey:$k,label,ttlDays,justification}' <<<"$b")")" || cert='{}'
    id="$(jq -r '.info.id' <<<"$cert")"
    item "break-glass certificate $label issued by the owner" valid_id "$id"
    valid_id "$id" || continue
    ledger_set ".breakGlass[\"$label\"] = \$v" "$id"
    jq -r '.certificate' <<<"$cert" >"$key-cert.pub"
    if [ "$(jq -r '.use // false' <<<"$b")" = true ]; then
      bg_ready() { docker exec "$c" sh -c 'cat /etc/ssh/jafari-team/principals/* | grep -q "^break-glass$"'; }
      wait_for 40 bg_ready || true
      bg_login() {
        ssh -F /dev/null -i "$key" -o CertificateFile="$key-cert.pub" -o IdentitiesOnly=yes \
          -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$TEAMS_DIR/keys/known_hosts" -o LogLevel=ERROR \
          -p "$(target_port "$target")" "$(tj '.breakGlass.users[0]')@127.0.0.1" 'id -un; sleep 3'
      }
      item "the break-glass certificate $label logs in" bg_login
      bg_used() { [ "$(api_as "$owner" GET "/api/v1/admin/audit?limit=20&kind=breakglass.used" | jq -r '.items | length')" -ge 1 ]; }
      item "…and its use is on record (breakglass.used, a critical notification)" wait_for 40 bg_used
    fi
    if [ "$(jq -r '.revoke // empty' <<<"$b")" != "" ]; then
      item "break-glass certificate $label revoked by the owner" api_is "$owner" '.revokedAt != null' \
        POST "/api/v1/admin/break-glass/$id/revoke" "$(jq -c '{comment: .revoke}' <<<"$b")"
    fi
  done < <(tjc '.breakGlass.certificates[]')

  # Wrong passwords: a lock-out and its notification.
  local person n
  person="$(tj .lockout.person)"
  for ((n = 0; n < $(tj .lockout.attempts); n++)); do
    ctl_as "$person" raw POST /api/v1/auth/local "$(jq -nc --arg e "$(email_of "$person")" \
      '{email:$e,password:"not-the-password-0",totp:null,login:null}')" >/dev/null
  done
  lockout() { [ "$(api_as "$owner" GET "/api/v1/admin/notifications?kind=login.lockout" | jq -r 'length')" -ge 1 ]; }
  item "$(tj .lockout.label)" wait_for 10 lockout
}
seed_four_eyes() {
  local owner settings p by answer change put sid
  owner="$(owner_login)"
  [ "$(tj '.fourEyes.enable')" = true ] || return 0
  settings="$(api_as "$owner" GET /api/v1/admin/settings/security)"
  if [ "$(jq -r .fourEyes <<<"$settings")" != true ]; then
    item "the owner switches «четыре глаза» on" \
      api_is "$owner" '.fourEyes == true' PUT /api/v1/admin/settings/security "$(jq -c '.fourEyes = true' <<<"$settings")"
    ledger_set '.fourEyes = true' ""
  fi
  pending_202() { [ "$(head -1 <<<"$answer")" = 202 ] && tail -n +2 <<<"$answer" | jq -e "$1"; }
  while IFS= read -r p; do
    by="$(jq -r .by <<<"$p")"
    browser "$by"
    case "$(jq -r .kind <<<"$p")" in
      policyCreate)
        answer="$(raw_as "$by" POST /api/v1/admin/policies "$(policy_body "$(jq -c .policy <<<"$p")")")"
        item "$(jq -r .label <<<"$p")" pending_202 '.status == "pending" and .kind == "policy.create"'
        ;;
      serverAddOsUser)
        sid="$(id_of servers "$(jq -r .server <<<"$p")")"
        put="$(api_as "$by" GET "/api/v1/admin/servers/$sid" | jq -c --argjson u "$(jq -c .osUser <<<"$p")" \
          '{name,host,port,environment,groupId,notes,breakGlassUsers:(.breakGlassUsers // []),enforceCertificatesOnly:(.enforceCertificatesOnly // false),
            osUsers:(.osUsers + [$u])}')"
        answer="$(raw_as "$by" PUT "/api/v1/admin/servers/$sid" "$put")"
        item "$(jq -r .label <<<"$p"): pending" pending_202 '.kind == "server.update"'
        ;;
      *) failed "unknown proposal kind in seed.json .teams.fourEyes" ; continue ;;
    esac
    change="$(tail -n +2 <<<"$answer" | jq -r '.id // empty')"
    valid_id "$change" || continue
    ledger_set '.pendingChanges = ((.pendingChanges // []) + [$v])' "$change"
    if [ "$(jq -r '.reject // empty' <<<"$p")" != "" ]; then
      local rby
      rby="$(jq -r .reject.by <<<"$p")"
      browser "$rby"
      item "$(jq -r .label <<<"$p"): rejected by $rby" api_is "$rby" '.status == "rejected"' \
        POST "/api/v1/admin/pending-changes/$change/reject" "$(jq -c '{comment: .reject.comment}' <<<"$p")"
    fi
  done < <(tjc '.fourEyes.proposals[]')
}

teams_seed() {
  teams_env create
  need jq python3 ssh ssh-keygen
  server_ready 2>/dev/null || die "the stand is not running: ./deploy.sh up teams"
  if [ "$(ledger_get '.complete // false')" = true ]; then
    say "already seeded ($REPORT); to seed again: ./deploy.sh unseed teams && ./deploy.sh seed teams"
    return 0
  fi
  if [ "$(ledger_get 'del(.owner, .retired, .round) | length')" -gt 0 ] 2>/dev/null; then
    say "an earlier seed stopped half way: removing what it made first"
    teams_unseed_run || die "unseed did not finish; see above"
  fi
  # Device names cannot be reused by a person who comes back: every seed round gets its own.
  ROUND=$(($(ledger_get '.round // (if (.retired // {}) | length > 0 then 1 else 0 end)') + 1))
  ledger_set '.round = ($v | tonumber)' "$ROUND"
  : >"$REPORT"
  : >>"$T_LOGS/seed.log"
  say "seeding from seed.json (a few minutes: every sign-in waits for a fresh TOTP code)…"
  seed_people
  seed_groups
  seed_servers
  seed_policies
  seed_gateway
  seed_agents
  seed_terminal
  seed_interactive
  seed_requests
  seed_security
  seed_four_eyes
  item "the audit chain verifies" api_is "$(owner_login)" '.ok == true' GET /api/v1/admin/audit/verify
  ledger_set '.complete = true' ""
  local bad
  bad="$(grep -c '^FAILED' "$REPORT" || true)"
  say "seeded: $(grep -c '^OK' "$REPORT" || true) ok, $bad failed ($REPORT; details: $T_LOGS/seed.log)"
  [ "$bad" -eq 0 ]
}

# ── unseed: exactly what the ledger lists; history (audit log, recordings,
#    revocation list, notifications, decided requests) is append-only in the
#    product and stays; people are deactivated, never deleted (the product
#    keeps them for the audit trail) and come back on the next seed ──
UNSEED_FAILED=0
undo() { # <what> <ledger entry to drop on success, jq path or ""> <command…>
  local what=$1 entry=$2
  shift 2
  if "$@" >>"$T_LOGS/seed.log" 2>&1; then
    echo "removed  $what"
    [ -z "$entry" ] || ledger_set "del($entry)" ""
  else
    echo "FAILED   $what" >&2
    UNSEED_FAILED=$((UNSEED_FAILED + 1))
  fi
}
seeded_ids() { ledger_get '[(.members // {})[]] | join(" ")'; }
teams_unseed_run() {
  local owner admin id key login label c t ids
  UNSEED_FAILED=0
  owner="$(owner_login)"
  browser "$owner" || die "cannot sign in as the owner $(email_of "$owner")"
  ids=" $(seeded_ids) "
  # An administrator made by seed, to approve what four-eyes holds.
  admin="$(tj '[.people[] | select(.role == "admin" and .state == "active")][0].login')"
  # 1. open four-eyes changes proposed by seeded people
  while IFS=$'\t' read -r id t; do
    case "$ids" in *" $t "*) undo "pending change $id" "" api_as "$owner" POST "/api/v1/admin/pending-changes/$id/reject" '{"comment":"unseed"}' ;; esac
  done < <(api_as "$owner" GET "/api/v1/admin/pending-changes?status=pending" 2>/dev/null |
    jq -r '(.items? // .)[] | select(.status == "pending") | [.id, .authorMemberId] | @tsv' || true)
  # 2. four-eyes off again, if seed switched it on (a second administrator approves)
  if [ "$(ledger_get '.fourEyes // false')" = true ]; then
    four_eyes_off() {
      local s answer change
      s="$(api_as "$owner" GET /api/v1/admin/settings/security)"
      [ "$(jq -r .fourEyes <<<"$s")" = true ] || return 0
      answer="$(raw_as "$owner" PUT /api/v1/admin/settings/security "$(jq -c '.fourEyes = false' <<<"$s")")"
      [ "$(head -1 <<<"$answer")" = 202 ] || [ "$(head -1 <<<"$answer")" = 200 ]
      change="$(tail -n +2 <<<"$answer" | jq -r 'select(.kind) | .id // empty')"
      if [ -n "$change" ]; then
        browser "$admin"
        api_as "$admin" POST "/api/v1/admin/pending-changes/$change/approve" '{"comment":"unseed"}' >/dev/null
      fi
      [ "$(api_as "$owner" GET /api/v1/admin/settings/security | jq -r .fourEyes)" = false ]
    }
    undo "«четыре глаза» (switched off again)" .fourEyes four_eyes_off
  fi
  # 3. access requests of seeded people: pending ones denied, running grants ended
  while IFS=$'\t' read -r id t; do
    case "$t" in
      pending) undo "access request $id (pending → denied)" "" api_as "$owner" POST "/api/v1/access/requests/$id/decide" '{"approve":false,"comment":"unseed"}' ;;
      approved) undo "access request $id (grant ended)" "" api_as "$owner" POST "/api/v1/admin/access-requests/$id/revoke" '{"comment":"unseed"}' ;;
    esac
  done < <(api_as "$owner" GET "/api/v1/admin/access-requests?limit=500" 2>/dev/null |
    jq -r --arg ids "$ids" --argjson now "$(date +%s)" '(.items? // .)[] | select(.memberId as $m | $ids | contains(" " + $m + " "))
      | select(.status == "pending" or (.status == "approved" and (.grantExpiresAt // 0) > $now)) | [.id, .status] | @tsv' || true)
  # 4. break-glass certificates (revoked; the product keeps them as history)
  while IFS=$'\t' read -r id label; do
    undo "break-glass certificate $label (revoked)" "" api_as "$owner" POST "/api/v1/admin/break-glass/$id/revoke" '{"comment":"unseed"}'
  done < <(api_as "$owner" GET /api/v1/admin/break-glass 2>/dev/null |
    jq -r --argjson mine "$(ledger_get '[(.breakGlass // {})[]]')" --argjson labels "$(tjc '[.breakGlass.certificates[].label]')" \
      --argjson bylabel "$(ledger_get '.breakGlassByLabel // false')" \
      '(.items? // .)[] | (.info // .) | select(.revokedAt == null) | select((.id as $i | $mine | index($i)) or ($bylabel and (.label as $l | $labels | index($l)))) | [.id, .label] | @tsv' || true)
  # 5. the gateway: process, registration, its local state
  if [ -n "$(ledger_get '.gateway // empty')" ]; then
    tproc_stop gateway "$GATEWAY_BIN"
    undo "gateway $(tj .gateway.name)" '.gateway, .hostCa' api_as "$owner" DELETE "/api/v1/admin/gateways/$(ledger_get .gateway)"
    rm -rf "$TEAMS_DIR/gateway"
    mkdir -p "$TEAMS_DIR/gateway"
  fi
  # 6. agents on the targets, and the plain key of the bypass login
  for t in $(ledger_get '(.agents // [])[]'); do
    c="$STAND-$t"
    unenroll() { docker exec "$c" jafari-team-agent unenroll --force && { docker exec "$c" pkill -f '^jafari-team-agent run' || true; }; }
    undo "agent on $t (unenrolled, team files removed from sshd)" ".agents[(.agents | index(\"$t\"))]" unenroll
  done
  if [ -n "$(ledger_get '.bypass // empty')" ]; then
    c="$STAND-$(ledger_get .bypass)"
    undo "plain key of $(tj .bypassLogin.user) on $(ledger_get .bypass)" .bypass docker exec "$c" rm -f "/home/$(tj .bypassLogin.user)/.ssh/authorized_keys"
  fi
  # 7. servers, policies, groups
  while IFS=$'\t' read -r key id; do undo "server $key" ".servers[\"$key\"]" api_as "$owner" DELETE "/api/v1/admin/servers/$id"; done < <(ledger_get '(.servers // {}) | to_entries[] | [.key, .value] | @tsv')
  while IFS=$'\t' read -r key id; do undo "policy $key" ".policies[\"$key\"]" api_as "$owner" DELETE "/api/v1/admin/policies/$id"; done < <(ledger_get '(.policies // {}) | to_entries[] | [.key, .value] | @tsv')
  while IFS=$'\t' read -r key id; do undo "group $key" ".groups[\"$key\"]" api_as "$owner" DELETE "/api/v1/admin/groups/$id"; done < <(ledger_get '(.groups // {}) | to_entries[] | [.key, .value] | @tsv')
  # 8. people: deactivated (sessions end, devices and certificates revoked)
  while IFS=$'\t' read -r login id; do
    deactivate() {
      local active
      active="$(api_as "$owner" GET "/api/v1/admin/members/$id" | jq -r 'if has("active") then .active else .member.active end')"
      [ "$active" = false ] || api_as "$owner" PATCH "/api/v1/admin/members/$id" '{"active":false}' >/dev/null
    }
    if undo "member $login (deactivated)" ".members[\"$login\"]" deactivate; [ -z "$(id_of members "$login")" ]; then
      ledger_set ".retired[\"$login\"] = \$v" "$id"
      rm -f "$TEAMS_DIR/browsers/$login.json"
      rm -rf "${TEAMS_DIR:?}/clients/$login"
    fi
  done < <(ledger_get '(.members // {}) | to_entries[] | [.key, .value] | @tsv')
  rm -rf "${TEAMS_DIR:?}/keys" && mkdir -p "$TEAMS_DIR/keys"
  rm -f "$REPORT"
  # What is gone, or history now, leaves the ledger; what failed stays in it for the next unseed.
  local tmp
  tmp="$(mktemp)"
  jq 'del(.requests, .pendingChanges, .breakGlass, .breakGlassByLabel, .complete, .from)
      | with_entries(select(.value != {} and .value != []))' "$LEDGER" >"$tmp" && mv "$tmp" "$LEDGER"
  [ "$UNSEED_FAILED" -eq 0 ]
}
teams_unseed() {
  teams_env create
  if ! [ "$(ledger_get 'del(.owner, .retired, .round) | length')" -gt 0 ] 2>/dev/null; then
    say "nothing seeded on this stand"
    return 0
  fi
  server_ready 2>/dev/null || die "the stand is not running: ./deploy.sh up teams"
  confirm "Remove everything \`seed teams\` made on the stand (manual data stays)?" || die "nothing changed"
  if teams_unseed_run; then
    say "unseeded; history stays (audit log, recordings, revocation list, decided requests). Seed again: ./deploy.sh seed teams"
  else
    die "$UNSEED_FAILED step(s) failed (log: $T_LOGS/seed.log); the ledger keeps the rest: $LEDGER"
  fi
}

# ── small repeatable demos (the seeded ones age: a request expires in 24 h) ──
file_request() { # <login> <seconds> <reason> -> the request's id
  browser "$1"
  api_as "$1" POST /api/v1/access/requests "$(jq -nc --argjson s "$2" --arg r "$3" \
    '{environment:"production",groupId:null,durationSecs:$s,reason:$r}')" | jq -r '.id'
}
teams_demo() {
  teams_env
  [ "$(ledger_get '.complete // false')" = true ] || die "the stand is not seeded: ./deploy.sh seed teams"
  local what=${1:-} id d now
  now="$(date +%H%M)"
  d() { tj ".demo.$1" | sed "s/{time}/$now/"; }
  case "$what" in
    request)
      id="$(file_request "$(d request.person)" "$(d request.secs)" "$(d request.reason)")"
      ledger_set '.requests = ((.requests // []) + [$v])' "$id"
      say "$(d request.person) asked for Production — pending (request $id); decide it in the web admin"
      ;;
    grant)
      id="$(file_request "$(d grant.person)" "$(d grant.secs)" "$(d grant.reason)")"
      ledger_set '.requests = ((.requests // []) + [$v])' "$id"
      browser "$(d grant.by)"
      api_as "$(d grant.by)" POST "/api/v1/access/requests/$id/decide" "$(jq -nc --arg c "$(d grant.comment)" '{approve:true,comment:$c}')" >/dev/null
      say "$(d grant.person) has Production now (request $id, approved by $(d grant.by))"
      ;;
    session)
      local server=${2:-$(d session.server)} lines=()
      mapfile -t lines < <(tj '.demo.session.lines[]')
      recorded_session "$(d session.person)" deploy "$server" "${lines[@]}" >/dev/null
      say "one more recorded session of $(d session.person) on $server (through the gateway): see Recordings in the web admin"
      ;;
    bypass)
      plain_key_login "$(tj ".servers[] | select(.key == \"$(d bypass.server)\") | .target")" "$(d bypass.user)"
      say "a login with a plain key (not a team certificate): sshd.accepted.bypass + a notification within ~${DEPLOY_TEAMS_AGENT_POLL_SECS} s"
      ;;
    *) usage_error "usage: ./deploy.sh teams demo request|grant|session [server name]|bypass" ;;
  esac
}

# ── the agentless target: honest ways to break and to repeat «Подготовить сервер» ──
teams_legacy() {
  teams_env
  local c="$STAND-legacy"
  case "${1:-}" in
    state)
      docker exec "$c" sh -c 'ls -l /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
        /etc/ssh/ssh_host_ed25519_key-cert.pub 2>&1; echo; chage -l deploy | grep -i "account expires"'
      ;;
    lock)
      docker exec "$c" chage -E 0 deploy
      say "deploy on legacy is expired: sshd refuses it, so the test login of «Подготовить сервер» fails and is rolled back (undo: ./deploy.sh teams legacy unlock)"
      ;;
    unlock) docker exec "$c" chage -E -1 deploy && say "deploy on legacy works again" ;;
    clean)
      docker exec "$c" sh -c 'rm -rf /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
        /etc/ssh/ssh_host_ed25519_key-cert.pub /var/tmp/jafari-team-prep && sshd -t && kill -HUP "$(cat /run/sshd.pid)"'
      say "legacy is not prepared again (team files removed, sshd reloaded)"
      ;;
    *) usage_error "usage: ./deploy.sh teams legacy state|lock|unlock|clean" ;;
  esac
}

# ── the ports as a program on Windows sees them (WSL2 localhost forwarding) ──
teams_wincheck() {
  teams_env
  local ps=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ports t name off
  [ -x "$ps" ] || not_applicable "no Windows PowerShell at $ps (not WSL)"
  ports="$DEPLOY_PORT_TEAMS_SERVER,$DEPLOY_PORT_TEAMS_GATEWAY"
  for t in "${TARGETS[@]}"; do IFS=: read -r name off _ _ <<<"$t"; ports="$ports,$((DEPLOY_PORT_TEAMS_TARGETS + off))"; done
  "$ps" -NoProfile -NonInteractive -Command "
    \$ProgressPreference = 'SilentlyContinue'
    foreach (\$p in $ports) {
      \$r = Test-NetConnection 127.0.0.1 -Port \$p -WarningAction SilentlyContinue
      '{0,-6} 127.0.0.1:{1}' -f \$(if (\$r.TcpTestSucceeded) {'ok'} else {'FAIL'}), \$p
    }
    foreach (\$u in '$URL/healthz', '$URL/readyz', '$URL/signin', '$URL/api/v1/meta') {
      try { \$w = Invoke-WebRequest -UseBasicParsing -Uri \$u -TimeoutSec 10
            '{0,-6} {1} -> HTTP {2}, {3} bytes' -f 'ok', \$u, \$w.StatusCode, \$w.Content.Length }
      catch { '{0,-6} {1} -> {2}' -f 'FAIL', \$u, \$_.Exception.Message }
    }" | tr -d '\r'
}

cmd_teams() { # project commands of the stand
  local what=${1:-}
  shift || true
  case "$what" in
    accounts) teams_accounts ;;
    totp) teams_totp "${1:-}" ;;
    demo) teams_demo "$@" ;;
    legacy) teams_legacy "${1:-}" ;;
    wincheck) teams_wincheck ;;
    *) usage_error "usage: ./deploy.sh teams accounts|totp <login>|demo …|legacy …|wincheck" ;;
  esac
}

# ═════════════════════════ server: the Team Server on one company machine ═════════════════════════
# Runs on the machine itself (--host local) or over ssh in the checkout there
# (DEPLOY_TEAM_CHECKOUT). Same data layout as the former team.sh: settings,
# keys and backups in ~/jafari-team, Compose project jafari-team, volumes
# jafari-team-tls and jafari-team-rust.
SINGLE="$ROOT/deploy/single-host"
RELEASE_REPO=startupjafari/jafari-terminal
RELEASE_IMAGE=ghcr.io/startupjafari/jafari-team-server
TEAM_PROJECT="jafari-team$SUFFIX"
TEAM_TLS_VOLUME="jafari-team$SUFFIX-tls"
TEAM_RUST_VOLUME="jafari-team$SUFFIX-rust"

qargs() { [ $# -eq 0 ] || printf '%q ' "$@"; } # shell-quoted words, nothing for none
srv_say() { printf '\033[1m# %s\033[0m\n' "$*"; }
srv_note() { printf '  %s\n' "$*"; }
srv_warn() { printf '\033[33m  ! %s\033[0m\n' "$*" >&2; }
rand() { openssl rand -hex "$1"; }

team_vars() { # the DEPLOY_TEAM_* settings as the server code names them
  export TEAM_DIR="${DEPLOY_TEAM_DIR:-$HOME/jafari-team}"
  export JAFARI_TEAM_TLS_VOLUME="$TEAM_TLS_VOLUME"
  TEAM_NAME="$DEPLOY_TEAM_NAME" TEAM_SPACE="$DEPLOY_TEAM_SPACE" TEAM_DISPLAY_NAME="$DEPLOY_TEAM_DISPLAY_NAME"
  TEAM_OWNER_EMAIL="$DEPLOY_TEAM_OWNER_EMAIL" TEAM_OWNER_NAME="$DEPLOY_TEAM_OWNER_NAME" TEAM_OWNER_LOGIN="$DEPLOY_TEAM_OWNER_LOGIN"
  TEAM_IP="$DEPLOY_TEAM_IP" TEAM_HTTPS_PORT="$DEPLOY_PORT_TEAM_HTTPS" TEAM_FROM="$DEPLOY_TEAM_FROM"
  TEAM_BACKUP_DIR="$DEPLOY_TEAM_BACKUP_DIR" TEAM_BACKUP_KEEP="$DEPLOY_TEAM_BACKUP_KEEP"
  RELEASE_URL="${DEPLOY_TEAM_RELEASE_URL:-https://github.com/$RELEASE_REPO/releases/download}"
  case "$TEAM_FROM" in '' | build | release) ;; *) usage_error "DEPLOY_TEAM_FROM must be build or release: $TEAM_FROM" ;; esac
}

compose() {
  docker compose --project-name "$TEAM_PROJECT" \
    --project-directory "$ROOT/deploy/team-server" \
    -f "$ROOT/deploy/team-server/docker-compose.yml" -f "$SINGLE/compose.single-host.yml" \
    --env-file "$TEAM_DIR/server.env" "$@"
}

srv_need_tools() {
  local t missing=()
  for t in docker openssl curl git base64; do command -v "$t" >/dev/null || missing+=("$t"); done
  [ ${#missing[@]} -eq 0 ] || die "install first: ${missing[*]}"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose …)"
  docker info >/dev/null 2>&1 || die "this user cannot use Docker (add it to the docker group or run as root)"
}

srv_load_settings() {
  if [ -f "$TEAM_DIR/site.env" ]; then
    # shellcheck disable=SC1091
    . "$TEAM_DIR/site.env"
  fi
  TEAM_IP=${TEAM_IP:-$(hostname -I | awk '{print $1}')}
  TEAM_HTTPS_PORT=${TEAM_HTTPS_PORT:-443}
  TEAM_DISPLAY_NAME=${TEAM_DISPLAY_NAME:-${TEAM_SPACE:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN:-${TEAM_OWNER_EMAIL:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN%@*}
  TEAM_OWNER_NAME=${TEAM_OWNER_NAME:-$TEAM_OWNER_LOGIN}
  TEAM_BACKUP_DIR=${TEAM_BACKUP_DIR:-$TEAM_DIR/backups}
  TEAM_BACKUP_KEEP=${TEAM_BACKUP_KEEP:-14}
  if [ "$TEAM_HTTPS_PORT" = 443 ]; then SRV_URL="https://$TEAM_NAME"; else SRV_URL="https://$TEAM_NAME:$TEAM_HTTPS_PORT"; fi
}

srv_need_installed() {
  [ -f "$TEAM_DIR/site.env" ] && [ -f "$TEAM_DIR/server.env" ] ||
    die "no installation in $TEAM_DIR (./deploy.sh server install)"
  srv_load_settings
}

srv_check_new_settings() {
  [ -n "${TEAM_NAME:-}" ] || usage_error "set DEPLOY_TEAM_NAME (the address employees type, e.g. team.example.local)"
  [ -n "${TEAM_SPACE:-}" ] || usage_error "set DEPLOY_TEAM_SPACE (short name of the space; it can never change)"
  [ -n "${TEAM_OWNER_EMAIL:-}" ] || usage_error "set DEPLOY_TEAM_OWNER_EMAIL (the first owner)"
  [ -n "${TEAM_IP:-}" ] || usage_error "cannot tell this machine's address: set DEPLOY_TEAM_IP"
  [[ "$TEAM_NAME" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
    usage_error "DEPLOY_TEAM_NAME must be a DNS name in lower case (team.example.local): $TEAM_NAME"
  [[ "$TEAM_SPACE" =~ ^[a-z0-9._-]{1,32}$ ]] ||
    usage_error "DEPLOY_TEAM_SPACE: lower-case letters, digits, '-', '_' or '.', at most 32: $TEAM_SPACE"
  [[ "$TEAM_OWNER_LOGIN" =~ ^[A-Za-z0-9._-]{1,32}$ ]] ||
    usage_error "DEPLOY_TEAM_OWNER_LOGIN: letters, digits, '-', '_' or '.', at most 32: $TEAM_OWNER_LOGIN"
  [[ "$TEAM_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || usage_error "DEPLOY_TEAM_IP must be an IPv4 address: $TEAM_IP"
  grep -qx "$TEAM_IP" <<<"$(hostname -I | tr ' ' '\n')" || die "$TEAM_IP is not an address of this machine (hostname -I)"
}

# Before the space exists the settings of this run win: an install that
# stopped half-way (clock, port, build) starts over with what was given now.
srv_save_settings() {
  mkdir -p "$TEAM_DIR"
  chmod 700 "$TEAM_DIR"
  local k new
  new=$(
    echo "# Jafari Team Server on this machine — written by deploy.sh server install; do not edit by hand."
    for k in TEAM_NAME TEAM_IP TEAM_HTTPS_PORT TEAM_SPACE TEAM_DISPLAY_NAME TEAM_OWNER_EMAIL \
      TEAM_OWNER_LOGIN TEAM_OWNER_NAME; do
      printf '%s=%q\n' "$k" "${!k}"
    done
  )
  # The first line is a comment; installs made by the former team.sh compare by the settings only.
  if [ -f "$TEAM_DIR/site.env" ] && [ "$(tail -n +2 <<<"$new")" != "$(tail -n +2 "$TEAM_DIR/site.env")" ]; then
    srv_note "settings differ from the unfinished install before: making the CA and configuration again"
    rm -rf "$TEAM_DIR/tls" "$TEAM_DIR/server.env" "$TEAM_DIR/dist"
  fi
  printf '%s\n' "$new" >"$TEAM_DIR/site.env"
}

# install: the values of this run, not an earlier unfinished one.
srv_new_settings() {
  TEAM_IP=${TEAM_IP:-$(hostname -I | awk '{print $1}')}
  TEAM_HTTPS_PORT=${TEAM_HTTPS_PORT:-443}
  TEAM_DISPLAY_NAME=${TEAM_DISPLAY_NAME:-${TEAM_SPACE:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN:-${TEAM_OWNER_EMAIL:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN%@*}
  TEAM_OWNER_NAME=${TEAM_OWNER_NAME:-$TEAM_OWNER_LOGIN}
  TEAM_BACKUP_DIR=${TEAM_BACKUP_DIR:-$TEAM_DIR/backups}
  TEAM_BACKUP_KEEP=${TEAM_BACKUP_KEEP:-14}
  if [ "$TEAM_HTTPS_PORT" = 443 ]; then SRV_URL="https://${TEAM_NAME:-}"; else SRV_URL="https://${TEAM_NAME:-}:$TEAM_HTTPS_PORT"; fi
}

srv_port_taken() { # <port> — by something that is not ours
  local who
  who=$(ss -Hltnp "sport = :$1" 2>/dev/null || true)
  [ -n "$who" ] && ! grep -q -e docker-proxy -e jafari-team <<<"$who"
}
srv_running() { [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$TEAM_PROJECT")" ]; }

# Certificates are short and TOTP codes live 30 s: a clock that is off breaks sign-in.
srv_check_clock() {
  local remote now skew
  remote=$(curl -sI --max-time 10 https://github.com | awk -F': ' 'tolower($1)=="date"{print $2}' | tr -d '\r')
  if [ -z "$remote" ]; then srv_warn "clock: could not compare with an outside clock (no HTTPS out?)"; return 0; fi
  now=$(date -u +%s)
  skew=$((now - $(date -u -d "$remote" +%s)))
  if [ "${skew#-}" -gt "$DEPLOY_TEAM_CLOCK_MAX" ]; then
    printf '\ndeploy.sh: this machine'"'"'s clock is off by %s s. Certificates and TOTP codes need it within a few seconds.\n' "$skew" >&2
    printf '           Fix NTP (deploy/single-host/README.md, «Время»), or set it once now:\n             sudo date -u -s "%s"\n' "$remote" >&2
    exit 1
  fi
  if [ "${skew#-}" -gt 5 ]; then
    srv_warn "clock: off by ${skew} s from an outside clock — works, but fix NTP (README, «Время»)"
  else
    srv_note "clock: off by ${skew} s from an outside clock — fine"
  fi
}

srv_make_ca() {
  local d="$TEAM_DIR/tls"
  [ -f "$d/ca.pem" ] && return 0
  # The CA is limited to this one name and address (name constraints, honoured
  # by Windows, browsers and rustls): a computer that trusts it trusts nothing
  # else signed with it, even if its key leaks.
  srv_say "making the internal CA for $TEAM_NAME and $TEAM_IP"
  mkdir -p "$d"
  chmod 700 "$d"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/O=$TEAM_DISPLAY_NAME/CN=Jafari Teams CA ($TEAM_NAME)" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;DNS:$TEAM_NAME,permitted;IP:$TEAM_IP/255.255.255.255" \
    -keyout "$d/ca.key" -out "$d/ca.pem" 2>/dev/null
  chmod 600 "$d/ca.key"
  chmod 644 "$d/ca.pem"
}

srv_make_server_cert() {
  local d="$TEAM_DIR/tls"
  # 825 days: the longest a private certificate may live for macOS; renew-tls makes a new one.
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$TEAM_NAME" \
    -keyout "$d/server.key.new" -out "$d/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,IP:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' \
    "$TEAM_NAME" "$TEAM_IP" >"$d/server.ext"
  openssl x509 -req -in "$d/server.csr" -CA "$d/ca.pem" -CAkey "$d/ca.key" -CAcreateserial \
    -days 825 -extfile "$d/server.ext" -out "$d/server.pem.new" 2>/dev/null
  rm -f "$d/server.csr" "$d/server.ext"
  chmod 600 "$d/server.key.new"
  chmod 644 "$d/server.pem.new"
  mv -f "$d/server.key.new" "$d/server.key"
  mv -f "$d/server.pem.new" "$d/server.pem"
}

# The server runs as UID 10001 in its image and must read its key: the pair
# goes into a volume owned by that user (no sudo on this machine).
srv_tls_volume() {
  docker volume inspect "$TEAM_TLS_VOLUME" >/dev/null 2>&1 || docker volume create "$TEAM_TLS_VOLUME" >/dev/null
  docker run --rm -v "$TEAM_DIR/tls:/in:ro" -v "$TEAM_TLS_VOLUME:/out" alpine:3 sh -euc '
    cp /in/server.pem /out/server.pem.new && cp /in/server.key /out/server.key.new
    chown 10001:10001 /out/server.pem.new /out/server.key.new
    chmod 0600 /out/server.key.new
    mv -f /out/server.key.new /out/server.key && mv -f /out/server.pem.new /out/server.pem' >/dev/null
}

srv_cert_days_left() {
  local end
  end=$(openssl x509 -enddate -noout -in "$TEAM_DIR/tls/server.pem" | cut -d= -f2)
  echo $((($(date -u -d "$end" +%s) - $(date -u +%s)) / 86400))
}

srv_make_env() {
  [ -f "$TEAM_DIR/server.env" ] && return 0
  local pg secret
  pg=$(rand 24)
  secret=$(rand 32)
  (
    umask 077
    cat >"$TEAM_DIR/server.env" <<EOF
# Jafari Team Server — written by deploy.sh server install. Secrets: keep this file to this machine.
# JAFARI_TEAM_SECRET seals the CA keys in the database: keep a copy away from this
# machine and away from the database backups (deploy.sh server secret; ADMIN_GUIDE §12).
JAFARI_TEAM_IMAGE=jafari-team-server:unbuilt
POSTGRES_DB=jafari_team
POSTGRES_USER=jafari_team
POSTGRES_PASSWORD=$pg
JAFARI_TEAM_DATABASE_URL=postgres://jafari_team:$pg@postgres:5432/jafari_team
JAFARI_TEAM_PUBLIC_URL=$SRV_URL
JAFARI_TEAM_LISTEN=0.0.0.0:8080
JAFARI_TEAM_BIND=$TEAM_IP:$TEAM_HTTPS_PORT
JAFARI_TEAM_TLS_CERT=/team-tls/server.pem
JAFARI_TEAM_TLS_KEY=/team-tls/server.key
JAFARI_TEAM_CONFIG=/team-config/server.toml
JAFARI_TEAM_SECRET=$secret
EOF
  )
}

# The command the web admin shows after «issue enrolment token»: it runs the
# installer of the agent files (server info), which knows this server's CA.
srv_make_toml() {
  cat >"$TEAM_DIR/server.toml" <<'EOF'
# Jafari Team Server — written by deploy.sh server. Environment (server.env) wins over this file.
agent_install_command = """sudo sh jafari-team-agent/setup-server.sh <<'JAFARI_TEAM_ENROLL_TOKEN'
{token}
JAFARI_TEAM_ENROLL_TOKEN"""
EOF
  chmod 644 "$TEAM_DIR/server.toml"
}

srv_set_env() { sed -i "s|^$1=.*|$1=$2|" "$TEAM_DIR/server.env"; } # <key> <value> in server.env

# The product version of this checkout (Cargo.toml, [workspace.package]).
product_version() {
  awk '/^\[workspace.package\]/ { s = 1; next } /^\[/ { s = 0 }
       s && $1 == "version" { gsub(/"/, "", $3); print $3; exit }' "$ROOT/Cargo.toml"
}
srv_current_image() { sed -n 's/^JAFARI_TEAM_IMAGE=//p' "$TEAM_DIR/server.env"; }

# build (from this checkout) or release (published files of its version).
# Not given: an update keeps where the running image came from.
srv_from() {
  local from=${TEAM_FROM:-}
  if [ -z "$from" ]; then
    case "$( [ -f "$TEAM_DIR/server.env" ] && srv_current_image)" in
      "$RELEASE_IMAGE":*) from=release ;;
      *) from=build ;;
    esac
  fi
  echo "$from"
}
srv_image_tag() {
  local v
  if [ "$(srv_from)" = release ]; then
    echo "$RELEASE_IMAGE:$(product_version)"
    return 0
  fi
  v=$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || echo local)
  echo "jafari-team-server:$v"
}
# The image a backup was made by: its file name keeps the tag (srv_backup).
srv_image_of_version() {
  if docker image inspect "$RELEASE_IMAGE:$1" >/dev/null 2>&1; then echo "$RELEASE_IMAGE:$1"; else echo "jafari-team-server:$1"; fi
}

srv_cpu_limit() { [ -n "$DEPLOY_TEAM_BUILD_CPUS" ] && echo "--cpus=$DEPLOY_TEAM_BUILD_CPUS" || true; }

srv_build_server() { # <image>
  if [ "$(srv_from)" = release ]; then
    srv_pull_server "$1"
    return 0
  fi
  if docker image inspect "$1" >/dev/null 2>&1; then
    srv_note "image $1 is already built"
    return 0
  fi
  srv_say "building the Team Server image $1 (the first time 15–30 min)"
  JAFARI_TEAM_IMAGE=$1 compose build migrate
}

# The released image, its signature checked when cosign is here (ADMIN_GUIDE §3).
srv_pull_server() { # <image>
  srv_say "pulling the Team Server image $1"
  docker pull -q "$1" >/dev/null || die "cannot pull $1 (is $(product_version) released? DEPLOY_TEAM_FROM=build builds it here)"
  if command -v cosign >/dev/null; then
    cosign verify "$1" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github\.com/$RELEASE_REPO/\.github/workflows/team-server-image\.yml@refs/tags/v" \
      >/dev/null || die "the signature of $1 does not verify: not using it"
    srv_note "signature of $1: ok (cosign)"
  else
    srv_warn "cosign is not installed: the signature of $1 is not checked (ADMIN_GUIDE §3)"
  fi
}

# The released agent archive (packaging/team-agent/build-release.sh): checked
# against the release's SHA256SUMS.txt, whose own signature is checked when
# cosign is here (docs/user/VERIFY.md).
srv_fetch_agent() {
  local v out base name dl f
  v=$(product_version)
  out="$TEAM_DIR/build"
  base="$RELEASE_URL/v$v"
  name="jafari-team-agent-$v-linux-x86_64.tar.gz"
  srv_say "downloading the agent $v from the release"
  dl=$(mktemp -d)
  for f in SHA256SUMS.txt SHA256SUMS.txt.sigstore.json "$name"; do
    curl -fsSL -o "$dl/$f" "$base/$f" ||
      { rm -rf "$dl"; die "cannot download $f of $v from $base (DEPLOY_TEAM_FROM=build builds the agent here)"; }
  done
  if command -v cosign >/dev/null; then
    cosign verify-blob "$dl/SHA256SUMS.txt" --bundle "$dl/SHA256SUMS.txt.sigstore.json" \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github\.com/$RELEASE_REPO/\.github/workflows/release\.yml@refs/tags/v" \
      >/dev/null || { rm -rf "$dl"; die "the signature of SHA256SUMS.txt does not verify"; }
    srv_note "signature of SHA256SUMS.txt: ok (cosign)"
  else
    srv_warn "cosign is not installed: only the checksum of the agent is checked"
  fi
  (cd "$dl" && grep -F "  $name" SHA256SUMS.txt | sha256sum -c --quiet -) ||
    { rm -rf "$dl"; die "checksum of $name does not match SHA256SUMS.txt"; }
  tar -xzf "$dl/$name" -C "$dl"
  rm -rf "$out/agent-target" "$out/licenses"
  mkdir -p "$out/agent-target/release" "$out/licenses"
  install -m 0755 "$dl/jafari-team-agent-$v/jafari-team-agent" "$out/agent-target/release/jafari-team-agent"
  install -m 0644 "$dl/jafari-team-agent-$v/LICENSE" "$dl/jafari-team-agent-$v/NOTICE" \
    "$dl/jafari-team-agent-$v/THIRD_PARTY_NOTICES.md" "$out/licenses/"
  echo "$v" >"$out/agent-release"
  rm -rf "$dl"
}

srv_get_agent() { # the agent of this version: built here or downloaded
  if [ "$(srv_from)" = release ]; then srv_fetch_agent; else rm -f "$TEAM_DIR/build/agent-release"; srv_build_agent; fi
}

srv_build_agent() {
  srv_say "building the agent (release, on Ubuntu 20.04: runs on Ubuntu 20.04+, Debian 11+, RHEL 9+)"
  local out="$TEAM_DIR/build"
  mkdir -p "$out/agent-target"
  # shellcheck disable=SC2046
  docker run --rm $(srv_cpu_limit) -v "$ROOT:/src:ro" -v "$out/agent-target:/target" \
    -v "$TEAM_RUST_VOLUME:/cache" -e CARGO_TARGET_DIR=/target \
    -e RUSTUP_HOME=/cache/rustup -e CARGO_HOME=/cache/cargo \
    -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    ubuntu:20.04 bash -euc '
      export DEBIAN_FRONTEND=noninteractive PATH=/cache/cargo/bin:$PATH
      apt-get update -qq && apt-get install -y -qq curl ca-certificates build-essential pkg-config >/dev/null
      [ -x /cache/cargo/bin/rustup ] || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path
      cd /src && cargo build --release --locked -q -p jafari-team-agent
      cargo metadata --format-version 1 --locked >/target/cargo-metadata.json
      chown -R "$HOST_UID:$HOST_GID" /target'
}

# LICENSE, NOTICE and THIRD_PARTY_NOTICES.md for the agent archive (ADR-0040).
srv_agent_notices() {
  local out="$TEAM_DIR/build"
  [ -f "$out/agent-release" ] && return 0 # a released archive brings its own notices
  [ -f "$out/agent-target/cargo-metadata.json" ] || srv_build_agent
  rm -rf "$out/licenses"
  mkdir -p "$out/licenses"
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT:/src:ro" -v "$TEAM_RUST_VOLUME:/cache:ro" \
    -v "$out:/out" node:24-bookworm-slim node /src/scripts/third-party-notices.mjs --target agent \
    --cargo-metadata /out/agent-target/cargo-metadata.json --out /out/licenses >/dev/null
}

# dist/: what other machines need. Public files only (the CA certificate, not its key).
srv_make_dist() {
  local d="$TEAM_DIR/dist" b
  srv_say "writing the files for computers and servers to $d"
  mkdir -p "$d"
  b=$(mktemp -d)
  mkdir "$b/jafari-team-agent"
  install -m 0755 "$TEAM_DIR/build/agent-target/release/jafari-team-agent" "$b/jafari-team-agent/jafari-team-agent"
  install -m 0644 "$ROOT/packaging/team-agent/install.sh" "$b/jafari-team-agent/install.sh"
  install -m 0644 "$ROOT/packaging/team-agent/setup-server.sh" "$b/jafari-team-agent/setup-server.sh"
  install -m 0644 "$TEAM_DIR/tls/ca.pem" "$b/jafari-team-agent/team-ca.pem"
  srv_agent_notices
  install -m 0644 "$TEAM_DIR/build/licenses/LICENSE" "$TEAM_DIR/build/licenses/NOTICE" \
    "$TEAM_DIR/build/licenses/THIRD_PARTY_NOTICES.md" "$b/jafari-team-agent/"
  printf 'TEAM_NAME=%s\nTEAM_IP=%s\nTEAM_URL=%s\nTEAM_HTTPS_PORT=%s\n' \
    "$TEAM_NAME" "$TEAM_IP" "$SRV_URL" "$TEAM_HTTPS_PORT" >"$b/jafari-team-agent/team.env"
  tar -C "$b" -czf "$d/jafari-team-agent.tar.gz.new" --owner=0 --group=0 jafari-team-agent
  mv -f "$d/jafari-team-agent.tar.gz.new" "$d/jafari-team-agent.tar.gz"
  rm -rf "$b"
  install -m 0644 "$TEAM_DIR/tls/ca.pem" "$d/team-ca.crt"
  # A UTF-8 BOM: Windows PowerShell 5.1 reads a script without it as ANSI.
  {
    printf '\xef\xbb\xbf'
    sed -e "s|@@TEAM_NAME@@|$TEAM_NAME|g" -e "s|@@TEAM_IP@@|$TEAM_IP|g" -e "s|@@TEAM_URL@@|$SRV_URL|g" \
      -e "s|@@TEAM_CA_B64@@|$(base64 -w0 "$TEAM_DIR/tls/ca.pem")|g" "$SINGLE/windows-setup.ps1.in"
  } >"$d/windows-setup.ps1"
}

srv_ready_once() {
  curl -sf --max-time 3 --cacert "$TEAM_DIR/tls/ca.pem" --resolve "$TEAM_NAME:$TEAM_HTTPS_PORT:$TEAM_IP" \
    "https://$TEAM_NAME:$TEAM_HTTPS_PORT/readyz" >/dev/null
}
srv_wait_ready() {
  local _
  for _ in $(seq 1 60); do
    srv_ready_once && return 0
    sleep 2
  done
  return 1
}

# The daily backup in this user's crontab (marker: # jafari-team backup).
backup_line() { echo "30 2 * * * DEPLOY_TEAM_DIR=$TEAM_DIR $ROOT/deploy.sh server backup --host local >>$TEAM_DIR/backup.log 2>&1 # jafari-team backup"; }
# An install made by the former deploy/single-host/team.sh has its line in the
# crontab: it points at a script that is gone now.
srv_fix_backup_schedule() {
  local cron
  cron="$(crontab -l 2>/dev/null || true)"
  grep -q '# jafari-team backup$' <<<"$cron" || return 0
  grep '# jafari-team backup$' <<<"$cron" | grep -qF "$ROOT/deploy.sh server backup" && return 0
  { grep -v '# jafari-team backup$' <<<"$cron" || true; backup_line; } | crontab -
  srv_note "daily backup in crontab now runs deploy.sh server backup (it ran team.sh before)"
}

srv_install() {
  srv_need_tools
  [ -f "$TEAM_DIR/init.txt" ] && die "already installed in $TEAM_DIR: ./deploy.sh server up | status | update"
  srv_new_settings
  srv_check_new_settings
  srv_save_settings
  srv_check_clock
  if srv_port_taken "$TEAM_HTTPS_PORT" && ! srv_running; then
    die "port $TEAM_HTTPS_PORT is taken on this machine (sudo ss -ltnp 'sport = :$TEAM_HTTPS_PORT')"
  fi
  srv_make_ca
  [ -f "$TEAM_DIR/tls/server.pem" ] || srv_make_server_cert
  srv_tls_volume
  srv_make_env
  srv_make_toml
  local image pw
  image=$(srv_image_tag)
  srv_build_server "$image"
  srv_set_env JAFARI_TEAM_IMAGE "$image"
  if [ "$(srv_from)" = release ] || [ ! -x "$TEAM_DIR/build/agent-target/release/jafari-team-agent" ]; then srv_get_agent; fi
  srv_make_dist

  srv_say "creating the space «$TEAM_SPACE» and its owner $TEAM_OWNER_EMAIL"
  compose up -d postgres
  pw="Init-$(rand 8)"
  (umask 077 && printf '%s\n' "$pw" >"$TEAM_DIR/owner-initial-password")
  (umask 077 && compose run --rm -T -e JAFARI_TEAM_INIT_OWNER_PASSWORD="$pw" team-server \
    init --space "$TEAM_SPACE" --name "$TEAM_DISPLAY_NAME" --owner-email "$TEAM_OWNER_EMAIL" \
    --owner-login "$TEAM_OWNER_LOGIN" --owner-name "$TEAM_OWNER_NAME" >"$TEAM_DIR/init.txt.tmp" 2>&1) ||
    { cat "$TEAM_DIR/init.txt.tmp" >&2; die "init failed"; }
  mv "$TEAM_DIR/init.txt.tmp" "$TEAM_DIR/init.txt"
  chmod 600 "$TEAM_DIR/init.txt"

  srv_say "starting the Team Server"
  compose up -d
  srv_wait_ready || die "the Team Server does not answer on $SRV_URL/readyz: ./deploy.sh server logs"
  srv_backup # ADMIN_GUIDE §4: a backup right after init, before the first server
  srv_info
  cat <<EOF

Next, in this order:
  1. Keep a copy of the server secret away from this machine: ./deploy.sh server secret
  2. Daily backups: ./deploy.sh server backup-schedule
  3. Sign in as the owner (above), then «Участники» → add the second owner.
EOF
}

srv_up() {
  srv_need_installed
  srv_check_clock
  srv_tls_volume
  compose up -d
  srv_wait_ready || die "the Team Server does not answer on $SRV_URL/readyz: ./deploy.sh server logs"
  srv_say "running: $SRV_URL"
}

srv_down() {
  srv_need_installed
  compose stop
  srv_say "stopped; data stays (./deploy.sh server up)"
}

srv_status() {
  srv_need_installed
  local rc=0 days last
  srv_say "Jafari Team Server — $SRV_URL ($(srv_current_image))"
  if srv_ready_once; then row team-server up "$SRV_URL/readyz"; else row team-server down "$SRV_URL/readyz does not answer"; rc=1; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$TEAM_PROJECT-postgres-1" 2>/dev/null)" = true ]; then
    row postgres up "container $TEAM_PROJECT-postgres-1"
  else row postgres down "container $TEAM_PROJECT-postgres-1"; rc=1; fi
  days=$(srv_cert_days_left)
  if [ "$days" -gt 30 ]; then row tls ok "certificate valid for $days more days"
  else row tls warn "certificate ends in $days days: ./deploy.sh server renew-tls"; rc=1; fi
  last=$(find "$TEAM_BACKUP_DIR" -maxdepth 1 -name 'jafari-team-*.dump' -newermt '-2 days' 2>/dev/null | sort | tail -n 1)
  if [ -n "$last" ]; then row backup ok "$(basename "$last")"
  else row backup warn "none in the last 2 days in $TEAM_BACKUP_DIR (./deploy.sh server backup, backup-schedule)"; rc=1; fi
  if grep '# jafari-team backup$' <<<"$(crontab -l 2>/dev/null || true)" | grep -qF "$ROOT/deploy.sh"; then row schedule ok "daily backup in crontab"
  elif grep -q '# jafari-team backup$' <<<"$(crontab -l 2>/dev/null || true)"; then row schedule warn "crontab still runs the removed team.sh: ./deploy.sh server update fixes it"; rc=1
  else row schedule -- "no daily backup (./deploy.sh server backup-schedule)"; fi
  return $rc
}

srv_info() {
  srv_need_installed
  cat <<EOF

Jafari Team Server
  Address (web admin and Terminal)  $SRV_URL   → $TEAM_IP
  Space                             $TEAM_SPACE («$TEAM_DISPLAY_NAME»)
  Owner                             $TEAM_OWNER_EMAIL / $(cat "$TEAM_DIR/owner-initial-password" 2>/dev/null || echo '?')
                                    (the first sign-in asks for a new password and sets up TOTP)
  Files for other machines          $TEAM_DIR/dist/
    windows-setup.ps1               each Windows computer, once, as administrator:
                                      powershell -ExecutionPolicy Bypass -File windows-setup.ps1
    jafari-team-agent.tar.gz        each Linux server, before «issue enrolment token» in the admin:
                                      tar xzf jafari-team-agent.tar.gz   (then the command from the admin)
    team-ca.crt                     the CA certificate by itself (other systems, browsers)
EOF
}

srv_backup() {
  srv_need_installed
  local dir=$TEAM_BACKUP_DIR stamp file ver
  mkdir -p "$dir"
  chmod 700 "$dir"
  stamp=$(date -u +%Y%m%d-%H%M%S)
  ver=$(srv_current_image)
  ver=${ver#*:}
  file="$dir/jafari-team-$stamp-$ver.dump"
  # shellcheck disable=SC2016
  (umask 077 && compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$file.tmp") ||
    { rm -f "$file.tmp"; die "pg_dump failed"; }
  compose exec -T postgres pg_restore --list <"$file.tmp" >/dev/null ||
    { rm -f "$file.tmp"; die "the dump does not read back (pg_restore --list)"; }
  mv "$file.tmp" "$file"
  find "$dir" -maxdepth 1 -name 'jafari-team-*.dump' -mtime +"$TEAM_BACKUP_KEEP" -delete
  srv_say "backup: $file ($(du -h "$file" | cut -f1)); restore needs the same version ($ver) and the same server secret"
}

srv_restore() { # <file.dump>
  srv_need_installed
  local file=${1:-} ver img answer
  [ -n "$file" ] && [ -f "$file" ] || usage_error "usage: ./deploy.sh server restore <backups/jafari-team-….dump> --host <host>"
  file=$(cd "$(dirname "$file")" && pwd)/$(basename "$file")
  ver=$(basename "$file" .dump)
  ver=${ver#jafari-team-*-*-}
  img=$(srv_image_of_version "$ver")
  docker image inspect "$img" >/dev/null 2>&1 ||
    die "the backup was made by $img and that image is not here: ./deploy.sh server update <that version>, or docker pull $RELEASE_IMAGE:$ver"
  printf 'Replace the whole database with %s?\nEverything after that moment is lost (a backup of the current state is made first). Type «restore»: ' \
    "$(basename "$file")" >&2
  read -r answer
  [ "$answer" = restore ] || die "nothing changed"
  srv_backup
  compose stop team-server
  # shellcheck disable=SC2016
  compose exec -T postgres sh -euc '
    psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
      -c "DROP DATABASE \"$POSTGRES_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$POSTGRES_DB\" OWNER \"$POSTGRES_USER\""
    pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' <"$file" ||
    die "restore failed; the backup made just before is in $TEAM_BACKUP_DIR"
  srv_set_env JAFARI_TEAM_IMAGE "$img"
  compose up -d
  srv_wait_ready || die "the Team Server does not answer after the restore: ./deploy.sh server logs team-server"
  srv_say "restored $(basename "$file") on $img. Compare the CA public keys in the admin with $TEAM_DIR/init.txt; repeat revocations made after the backup"
}

srv_backup_schedule() {
  srv_need_installed
  if grep -q '# jafari-team backup$' <<<"$(crontab -l 2>/dev/null || true)"; then
    srv_fix_backup_schedule
    srv_say "the daily backup is in this user's crontab"
    return 0
  fi
  { crontab -l 2>/dev/null || true; backup_line; } | crontab -
  srv_say "daily backup at 02:30 added to this user's crontab (log: $TEAM_DIR/backup.log)"
}

srv_update() {
  srv_need_installed
  srv_check_clock
  local old new
  old=$(srv_current_image)
  new=$(srv_image_tag)
  [ "$old" != "$new" ] || srv_note "same version as running ($new): rebuilding the agent files only"
  srv_backup
  srv_build_server "$new"
  srv_set_env JAFARI_TEAM_IMAGE "$new"
  srv_make_toml
  compose up -d
  if ! srv_wait_ready; then
    srv_warn "the new version does not answer; back to $old: set JAFARI_TEAM_IMAGE=$old in $TEAM_DIR/server.env,"
    srv_warn "restore the backup above if the migration ran (README, «Восстановление»), ./deploy.sh server up"
    die "update failed: ./deploy.sh server logs team-server"
  fi
  srv_get_agent
  srv_make_dist
  srv_fix_backup_schedule
  srv_say "updated: $old → $new. Update the agents: copy the new $TEAM_DIR/dist/jafari-team-agent.tar.gz, then"
  srv_note "sudo sh jafari-team-agent/setup-server.sh   (keeps the enrolment, replaces the binary)"
}

srv_renew_tls() {
  srv_need_installed
  srv_make_server_cert
  srv_tls_volume
  srv_say "new certificate until $(openssl x509 -enddate -noout -in "$TEAM_DIR/tls/server.pem" | cut -d= -f2); the server picks it up within a minute"
}

srv_secret() {
  srv_need_installed
  cat >&2 <<'EOF'
The server secret seals the CA keys in the database. Whoever has it AND a database
backup can sign in to every server of the team. Keep it in a password manager or
on paper in a safe — never next to the backups, never in mail, chat or git.
EOF
  sed -n 's/^JAFARI_TEAM_SECRET=//p' "$TEAM_DIR/server.env"
}

# The git step of `server update [ref]`: a bash script, the same here and over
# ssh (where the checkout may still be one without deploy.sh).
git_step_script() { # <ref or version or "">
  cat <<EOF
set -euo pipefail
ref=$(printf '%q' "$1")
git diff --quiet && git diff --cached --quiet || { echo "deploy.sh: the checkout \$(pwd) has local changes: not updating" >&2; exit 1; }
if [ -n "\$ref" ]; then
  git fetch --tags --quiet origin
  case "\$ref" in [0-9]*.[0-9]*.[0-9]*) ref="v\$ref" ;; esac
  if git show-ref --verify --quiet "refs/remotes/origin/\$ref"; then
    git checkout --quiet "\$ref" 2>/dev/null || git checkout --quiet -b "\$ref" "origin/\$ref"
    git merge --ff-only --quiet "origin/\$ref"
  else
    git checkout --quiet --detach "\$ref"
  fi
elif git symbolic-ref -q HEAD >/dev/null; then
  git pull --ff-only --quiet
else
  echo "# detached at \$(git describe --tags --always): nothing to pull (give a ref or version to move)"
fi
echo "# checkout: \$(git describe --tags --always) in \$(pwd)"
EOF
}

SERVER_ACTIONS="install update status logs down up backup restore backup-schedule renew-tls files secret info"
server_local() { # <action> [args…] — on this machine
  local action=$1
  shift
  team_vars
  case "$action" in
    install) [ $# -eq 0 ] || usage_error "server install takes no arguments (settings: DEPLOY_TEAM_*)"; srv_install ;;
    update)
      if [ "$DEPLOY_SERVER_GIT" != 0 ]; then
        (cd "$ROOT" && bash -c "$(git_step_script "${1:-}")")
        # The checkout may carry a new deploy.sh: let it do the rest.
        exec env DEPLOY_SERVER_GIT=0 "$ROOT/deploy.sh" server update --host local
      fi
      srv_update
      ;;
    status) srv_status ;;
    logs)
      srv_need_installed
      if [ "$FOLLOW" = 1 ]; then compose logs --tail 200 -f "$@"; else compose logs --tail 200 "$@"; fi
      ;;
    down) srv_down ;;
    up) srv_up ;;
    backup) srv_backup ;;
    restore) srv_restore "${1:-}" ;;
    backup-schedule) srv_backup_schedule ;;
    renew-tls) srv_renew_tls ;;
    files) srv_need_installed && srv_make_dist ;;
    secret) srv_secret ;;
    info) srv_info ;;
  esac
}

server_remote() { # <host> <action> [args…] — over ssh, in the checkout there
  local host=$1 action=$2 script b64 v line tty=() envs=()
  shift 2
  for v in $(compgen -v | grep -E '^DEPLOY_(TEAM_|PORT_TEAM_HTTPS$|NAME$)' || true); do
    case "$v" in DEPLOY_TEAM_CHECKOUT | DEPLOY_TEAM_GIT_URL) continue ;; esac
    [ -n "${!v}" ] && envs+=("$v=${!v}")
  done
  [ "$FOLLOW" = 1 ] || envs+=(DEPLOY_NO_FOLLOW=1)
  script="set -euo pipefail
cd \"\$HOME\"
dir=$(printf '%q' "$DEPLOY_TEAM_CHECKOUT")
"
  case "$action" in
    install)
      script+="[ -d \"\$dir/.git\" ] || git clone --quiet $(printf '%q' "$DEPLOY_TEAM_GIT_URL") \"\$dir\"
cd \"\$dir\"
"
      ;;
    update)
      script+="cd \"\$dir\" 2>/dev/null || { echo \"deploy.sh: no checkout ~/\$dir on \$(hostname): server install first\" >&2; exit 1; }
$(git_step_script "${1:-}")
"
      set -- # the ref was used by the git step
      ;;
    *)
      script+="cd \"\$dir\" 2>/dev/null || { echo \"deploy.sh: no checkout ~/\$dir on \$(hostname)\" >&2; exit 1; }
"
      ;;
  esac
  script+="[ -x ./deploy.sh ] || { echo \"deploy.sh: \$(pwd) has no deploy.sh yet: ./deploy.sh server update --host … brings it\" >&2; exit 1; }
exec env DEPLOY_SERVER_GIT=0 $(qargs "${envs[@]}")./deploy.sh server $(printf '%q' "$action") --host local $(qargs "$@")"
  if [ "$DRY_RUN" = 1 ]; then
    echo "dry-run: ssh $host bash -c <script>; the script:"
    while IFS= read -r line; do echo "  | $line"; done <<<"$script"
    return 0
  fi
  need ssh
  [ -t 0 ] && [ -t 1 ] && tty=(-t)
  b64="$(printf '%s' "$script" | base64 -w0)"
  # shellcheck disable=SC2029 # $b64 is meant to expand here: the script travels inside the command
  ssh "${tty[@]}" "$host" "bash -c \"\$(printf %s $b64 | base64 -d)\""
}

cmd_server() {
  local action=${1:-}
  [ -n "$action" ] || usage_error "usage: ./deploy.sh server <$(tr ' ' '|' <<<"$SERVER_ACTIONS")> --host <ssh target|local>"
  shift
  case " $SERVER_ACTIONS " in *" $action "*) ;; *) usage_error "unknown server action: $action (one of: $SERVER_ACTIONS)" ;; esac
  case "$action" in
    update | restore | logs) ;;
    *) [ $# -eq 0 ] || usage_error "server $action takes no arguments: $*" ;;
  esac
  [ "$action" != restore ] || [ $# -eq 1 ] || usage_error "usage: ./deploy.sh server restore <dump on the server> --host <host>"
  [ "$action" != update ] || [ $# -le 1 ] || usage_error "usage: ./deploy.sh server update [ref|version] --host <host>"
  [ -n "$DEPLOY_HOST" ] || usage_error "server commands need an explicit host: --host <ssh target> (or DEPLOY_HOST); on the machine itself: --host local"
  if [ "$DEPLOY_HOST" = local ]; then
    if [ "$DRY_RUN" = 1 ]; then echo "dry-run: on this machine: server $action $*"; return 0; fi
    server_local "$action" "$@"
  else
    server_remote "$DEPLOY_HOST" "$action" "$@"
  fi
}

# ═════════════════════════ generic commands ═════════════════════════
component_ok() { # <component> <command> -> dies with 2 when not applicable
  local c=$1 cmd=$2
  case " ${COMPONENTS[*]} " in *" $c "*) ;; *) usage_error "unknown component: $c (one of: ${COMPONENTS[*]})" ;; esac
  case "$c:$cmd" in
    cli:up | cli:down | cli:restart | cli:logs | cli:status)
      not_applicable "cli is a command, not a service: ./deploy.sh build cli, then run target/debug/jafari (or cargo run -p jafari-terminal-cli -- --help)" ;;
    cli:reset | cli:seed | cli:unseed | desktop:seed | desktop:unseed)
      not_applicable "$c has no demo data of its own (the desktop app keeps its data in the real user profile, which deploy.sh never writes)" ;;
    desktop:reset) not_applicable "desktop has no data of deploy.sh: its data is your real Jafari Terminal profile, which deploy.sh never deletes" ;;
    teams-admin:reset | teams-admin:seed | teams-admin:unseed)
      not_applicable "teams-admin keeps no data: its mock data is compiled in from seed.json (.teamAdmin) on every start; edit seed.json and restart" ;;
  esac
}
fn() { tr '-' '_' <<<"$1"; }

cmd_up() {
  local c=${1:-$DEFAULT_COMPONENT}
  component_ok "$c" up
  "$(fn "$c")_up"
  [ "$DRY_RUN" = 1 ] || "$(fn "$c")_status" || true
}
cmd_down() {
  local c=${1:-$DEFAULT_COMPONENT}
  component_ok "$c" down
  "$(fn "$c")_down"
}
cmd_restart() { cmd_down "$@"; cmd_up "$@"; }
cmd_status() {
  local c rc=0 r
  if [ -n "${1:-}" ]; then
    component_ok "$1" status
    "$(fn "$1")_status" || r=$?
    [ "${r:-0}" -eq 0 ] || return 1
    return 0
  fi
  for c in desktop teams-admin teams; do
    r=0
    "$(fn "$c")_status" || r=$?
    [ "$r" -eq 1 ] && rc=1
  done
  return $rc
}
cmd_logs() {
  local c=${1:-$DEFAULT_COMPONENT}
  component_ok "$c" logs
  case "$c" in
    teams) teams_logs ;;
    *)
      [ -f "$LOGS/$c.log" ] || die "no log yet: $LOGS/$c.log"
      if [ "$FOLLOW" = 1 ]; then tail -n 50 -F "$LOGS/$c.log"; else tail -n 200 "$LOGS/$c.log"; fi
      ;;
  esac
}
cmd_reset() {
  local c=${1:-$DEFAULT_COMPONENT}
  component_ok "$c" reset
  teams_reset
}
cmd_seed() {
  local c=${1:-teams}
  component_ok "$c" seed
  teams_seed
}
cmd_unseed() {
  local c=${1:-teams}
  component_ok "$c" unseed
  teams_unseed
}
cmd_build() {
  local c=${1:-$DEFAULT_COMPONENT}
  [ $# -eq 0 ] || shift
  case "$c" in --release) set -- --release "$@"; c=desktop ;; esac
  case "$c" in
    desktop) desktop_build "$@" ;;
    cli) cli_build "$@" ;;
    teams) teams_build ;;
    teams-admin) teams_admin_build ;;
    *) usage_error "unknown component: $c (one of: ${COMPONENTS[*]})" ;;
  esac
}

cmd_test() { # what CI runs (.github/workflows/ci.yml)
  local what=${1:-main}
  case "$what" in
    main | js | rust) ;;
    teams) run "$E2E/run.sh"; run "$E2E/ca-leak.sh"; return ;;
    ssh) run "$ROOT/scripts/test-ssh-openssh.sh"; return ;;
    *) usage_error "usage: ./deploy.sh test [main|js|rust|teams|ssh]" ;;
  esac
  if [ "$what" != rust ]; then
    use_node
    say "JavaScript: format, lint, typecheck, tests, licences, versions"
    (cd "$ROOT" && run pnpm format:check && run pnpm lint && run pnpm typecheck && run pnpm test &&
      run node scripts/check-js-licenses.mjs && run node scripts/version.mjs check &&
      run node --test scripts/updater-manifest.test.mjs)
  fi
  if [ "$what" != js ]; then
    say "Rust: fmt, clippy, tests"
    (cd "$ROOT" && run cargo fmt --all --check && run cargo clippy --workspace --all-targets --locked -- -D warnings &&
      run cargo test --workspace --locked --no-fail-fast)
  fi
}

state_get() { sed -n "s/^$1=//p" "$STATE_DIR/state" 2>/dev/null || true; }
state_put() { # <key> <value>
  mkdir -p "$STATE_DIR"
  { grep -v "^$1=" "$STATE_DIR/state" 2>/dev/null || true; echo "$1=$2"; } >"$STATE_DIR/state.new"
  mv "$STATE_DIR/state.new" "$STATE_DIR/state"
}
current_ref() { git -C "$ROOT" symbolic-ref -q --short HEAD || git -C "$ROOT" rev-parse --short HEAD; }
cmd_switch() {
  local ref=${1:-} before running=() c r
  [ -n "$ref" ] || usage_error "usage: ./deploy.sh switch <branch|tag|commit|->"
  if [ "$ref" = - ]; then
    ref="$(state_get previous)"
    [ -n "$ref" ] || die "no previous ref in $STATE_DIR/state"
  fi
  [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || die "the working tree has changes: commit or stash them first"
  git -C "$ROOT" rev-parse --verify --quiet "$ref^{commit}" >/dev/null || git -C "$ROOT" fetch --quiet --tags origin
  git -C "$ROOT" rev-parse --verify --quiet "$ref^{commit}" >/dev/null ||
    git -C "$ROOT" rev-parse --verify --quiet "origin/$ref^{commit}" >/dev/null || die "no such ref: $ref"
  before="$(current_ref)"
  for c in desktop teams-admin teams; do
    r=0
    "$(fn "$c")_status" >/dev/null 2>&1 || r=$?
    [ "$r" -eq 3 ] || running+=("$c")
  done
  for c in "${running[@]}"; do cmd_down "$c"; done
  if git -C "$ROOT" show-ref --verify --quiet "refs/heads/$ref" || git -C "$ROOT" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
    run git -C "$ROOT" switch "$ref"
  else
    run git -C "$ROOT" switch --detach "$ref"
  fi
  state_put previous "$before"
  state_put current "$(current_ref)"
  # The new checkout carries its own deploy.sh: it builds and starts.
  for c in "${running[@]}"; do
    [ "$c" = teams ] && run "$ROOT/deploy.sh" build teams
    run "$ROOT/deploy.sh" up "$c"
  done
  say "switched: $before → $(current_ref)${running[*]:+ (restarted: ${running[*]})}"
}

cmd_config() {
  local v
  echo "# effective settings (defaults < deploy.env < environment); secrets hidden"
  echo "ROOT=$ROOT"
  echo "state dir: $STATE_DIR"
  echo "teams stand data: $TEAMS_DIR (containers/volumes $STAND-*)"
  echo "seed file: $SEED_FILE"
  for v in $(compgen -v | grep '^DEPLOY_' | sort); do
    case "$v" in *SECRET* | *PASSWORD* | *TOKEN*) echo "$v=(hidden)" ;; *) echo "$v=${!v}" ;; esac
  done
  [ -f "$ROOT/deploy.env" ] && echo "# deploy.env: $ROOT/deploy.env" || echo "# no deploy.env (copy deploy.env.example)"
  if [ -f "$TEAMS_DIR/env" ]; then echo "# stand secrets in $TEAMS_DIR/env: STAND_PG_PASSWORD=(hidden) STAND_SECRET=(hidden)"; fi
}

doctor_tool() { # <tool> <version command> [needed for] [optional]
  local out
  if command -v "$1" >/dev/null; then
    out="$(eval "$2" 2>&1 | head -n 1 | cut -c1-70)"
    row "$1" ok "${out:-present}"
  elif [ -n "${4:-}" ]; then
    row "$1" absent "${3:-}"
  else
    row "$1" missing "${3:-}"
    DOCTOR_FAILED=1
  fi
}
doctor_port() { # <name> <port> <component status fn>
  local r=0
  if ! port_open "$2"; then row ":$2" free "$1"; return; fi
  "$3" >/dev/null 2>&1 || r=$?
  if [ "$r" -ne 3 ]; then row ":$2" ours "$1 (started by deploy.sh)"; else row ":$2" taken "$1 — by something else (set DEPLOY_PORT_*)"; DOCTOR_FAILED=1; fi
}
node_major() { local v=${1#v}; echo "${v%%.*}"; }
cmd_doctor() {
  DOCTOR_FAILED=0
  local want node
  want="$(tr -d ' \n' <"$ROOT/.nvmrc")"
  echo "# tools"
  doctor_tool git "git --version"
  doctor_tool bash "echo \$BASH_VERSION"
  if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
    node="$(bash -c ". \"${NVM_DIR:-$HOME/.nvm}/nvm.sh\" >/dev/null; cd \"$ROOT\" && nvm use >/dev/null 2>&1 && node -v" 2>/dev/null || true)"
    if [ "${node#v}" != "$node" ] && [ "$(node_major "$node")" = "$want" ]; then row node ok "$node through nvm (.nvmrc: $want)"; else row node missing "nvm install $want"; DOCTOR_FAILED=1; fi
    node="$(bash -c ". \"${NVM_DIR:-$HOME/.nvm}/nvm.sh\" >/dev/null; cd \"$ROOT\" && nvm use >/dev/null 2>&1 && pnpm -v" 2>/dev/null || true)"
    if [ -n "$node" ]; then row pnpm ok "$node (package.json: $(sed -n 's/.*"pnpm@\([^"]*\)".*/\1/p' "$ROOT/package.json"))"; else row pnpm missing "corepack enable"; DOCTOR_FAILED=1; fi
  else
    row nvm missing "Node $want comes through nvm and .nvmrc"
    DOCTOR_FAILED=1
  fi
  doctor_tool cargo "cargo --version" "Rust (rust-toolchain.toml)"
  doctor_tool docker "docker --version" "teams stand, server, CI scripts"
  doctor_tool jq "jq --version" "teams stand, seed"
  doctor_tool python3 "python3 --version" "teams stand"
  doctor_tool curl "curl --version"
  doctor_tool ssh "ssh -V" "teams stand, server --host"
  doctor_tool openssl "openssl version" "server"
  doctor_tool shellcheck "shellcheck --version | sed -n 2p" "lint of deploy.sh" optional
  if pkg-config --exists webkit2gtk-4.1 2>/dev/null; then row webkit2gtk ok "$(pkg-config --modversion webkit2gtk-4.1) (Tauri on Linux)"
  else row webkit2gtk missing "Tauri on Linux: docs/development/TOOLCHAIN.md §2"; DOCTOR_FAILED=1; fi
  if docker info >/dev/null 2>&1; then row docker-daemon ok "reachable"; else row docker-daemon down "teams needs it"; DOCTOR_FAILED=1; fi
  echo "# ports"
  doctor_port desktop "$DEPLOY_PORT_DESKTOP" desktop_status
  doctor_port teams-admin "$DEPLOY_PORT_TEAMS_ADMIN" teams_admin_status
  local p t name off
  for p in "$DEPLOY_PORT_TEAMS_SERVER:server" "$DEPLOY_PORT_TEAMS_GATEWAY:gateway" "$DEPLOY_PORT_TEAMS_PG:postgres"; do
    doctor_port "teams ${p#*:}" "${p%%:*}" teams_status
  done
  for t in "${TARGETS[@]}"; do
    IFS=: read -r name off _ _ <<<"$t"
    doctor_port "teams target $name" $((DEPLOY_PORT_TEAMS_TARGETS + off)) teams_status
  done
  return "$DOCTOR_FAILED"
}

cmd_help() {
  cat <<EOF
deploy.sh — Jafari Terminal: run, stop, build, test, seed, server install

  ./deploy.sh help                         this list
  ./deploy.sh doctor                       tools and versions, free ports
  ./deploy.sh up [component]               build when needed and start (default: $DEFAULT_COMPONENT)
  ./deploy.sh down [component]             stop; data stays
  ./deploy.sh restart [component]
  ./deploy.sh status [component]           what runs, addresses, accounts; exit 1 if something is broken
  ./deploy.sh logs [component] [--no-follow]
  ./deploy.sh reset teams [--yes]          down + wipe the stand (containers, volumes, data)
  ./deploy.sh build [component] [--release [bundles]]
                                           desktop: debug app (--release: installers for this OS,
                                           e.g. --release deb,appimage); cli; teams; teams-admin
  ./deploy.sh test [main|js|rust|teams|ssh] the checks of CI (main = js + rust)
  ./deploy.sh switch <ref> | -             change branch/tag: refuses a dirty tree; down → switch → build → up
  ./deploy.sh config                       effective settings, secrets hidden
  ./deploy.sh seed [teams]                 demo data from seed.json into the running stand (safe to repeat)
  ./deploy.sh unseed [teams] [--yes]       remove exactly what seed made; manual data stays
  ./deploy.sh teams accounts | totp <login> | demo request|grant|session|bypass
                    | legacy state|lock|unlock|clean | wincheck
                                           helpers of the Teams stand (docs/teams/TEST_STAND.md)
  ./deploy.sh server <action> --host <ssh target|local>
        install                            first install (DEPLOY_TEAM_NAME, _SPACE, _OWNER_EMAIL, …)
        update [ref|version]               git pull / checkout, backup, rebuild, restart; data kept
        status | logs [service] | down | up | backup | restore <dump> | backup-schedule
        renew-tls | files | secret | info  (deploy/single-host/README.md)

Components:
  desktop       (default) Jafari Terminal desktop: Vite :$DEPLOY_PORT_DESKTOP + the Tauri window
  teams-admin   the Teams web admin on mock data from seed.json: http://127.0.0.1:$DEPLOY_PORT_TEAMS_ADMIN
  teams         the manual-check stand: Team Server :$DEPLOY_PORT_TEAMS_SERVER, gateway :$DEPLOY_PORT_TEAMS_GATEWAY,
                targets :$DEPLOY_PORT_TEAMS_TARGETS…, PostgreSQL :$DEPLOY_PORT_TEAMS_PG
  cli           the command-line client (build only)

Options: --yes  --dry-run (print what would run)  --no-follow  --host <h>
Exit codes: 0 ok, 1 failure or something not running, 2 wrong call or not applicable.
EOF
}

main() {
  local args=() a cmd
  while [ $# -gt 0 ]; do
    a=$1
    shift
    case "$a" in
      --yes | -y) ASSUME_YES=1 ;;
      --dry-run) DRY_RUN=1 ;;
      --no-follow) FOLLOW=0 ;;
      -f | --follow) FOLLOW=1 ;;
      --host) [ $# -gt 0 ] || usage_error "--host needs a value"; DEPLOY_HOST=$1; shift ;;
      --host=*) DEPLOY_HOST=${a#--host=} ;;
      *) args+=("$a") ;;
    esac
  done
  [ "${DEPLOY_NO_FOLLOW:-0}" = 1 ] && FOLLOW=0
  set -- "${args[@]}"
  cmd=${1:-help}
  [ $# -eq 0 ] || shift
  case "$cmd" in
    help | -h | --help) cmd_help ;;
    doctor) cmd_doctor ;;
    config) cmd_config ;;
    up | down | restart | logs | reset | seed | unseed)
      [ $# -le 1 ] || usage_error "$cmd takes one component at most: $*"
      "cmd_$cmd" "$@"
      ;;
    status) [ $# -le 1 ] || usage_error "status takes one component at most"; cmd_status "$@" ;;
    build) cmd_build "$@" ;;
    test) cmd_test "$@" ;;
    switch) [ $# -eq 1 ] || usage_error "usage: ./deploy.sh switch <ref>"; cmd_switch "$1" ;;
    server) cmd_server "$@" ;;
    teams) cmd_teams "$@" ;;
    *) usage_error "unknown command: $cmd" ;;
  esac
}

main "$@"; exit $?
