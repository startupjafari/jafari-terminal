#!/usr/bin/env bash
# A persistent manual test stand of Jafari Terminal Teams — the same real
# programs as run.sh and gateway.sh, but left running and filled with
# content, so that a person can click through the web admin and a Terminal.
#
#   PostgreSQL (container) -> jafari-team-server migrate / init / serve (host
#   process, serving the built web admin) -> four OpenSSH targets (containers;
#   three with jafari-team-agent, one agentless and not prepared) ->
#   jafari-team-gateway (host process) -> people, groups, policies, access
#   requests, a four-eyes change, break-glass certificates, recorded sessions.
#
#   tests/teams-e2e/stand.sh up        start everything (first time: build, seed)
#   tests/teams-e2e/stand.sh down      stop it; the data stays
#   tests/teams-e2e/stand.sh status    what runs, what does not (exit 1 if not all)
#   tests/teams-e2e/stand.sh reset     down + wipe the data + up
#   tests/teams-e2e/stand.sh accounts  logins, passwords, current TOTP codes
#   tests/teams-e2e/stand.sh totp <login>
#   tests/teams-e2e/stand.sh demo request|grant|session [server]|bypass
#   tests/teams-e2e/stand.sh legacy state|lock|unlock|clean
#   tests/teams-e2e/stand.sh wincheck  the ports as Windows sees them (WSL2)
#   tests/teams-e2e/stand.sh build     rebuild the binaries, the web admin, the image
#
# Everything listens on 127.0.0.1 only. Debug builds. All passwords here are
# test values of a throwaway stand. Guide: docs/teams/TEST_STAND.md.
#
# Environment: JAFARI_STAND_DIR (state, default ~/.local/share/jafari-teams-stand),
# CARGO_TARGET_DIR (remembered in the state after the first `up`).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
STATE="${JAFARI_STAND_DIR:-$HOME/.local/share/jafari-teams-stand}"
RUN="$STATE/run"
LOGS="$STATE/logs"

# ── addresses: none of them used by run.sh / gateway.sh ──
PG_PORT=55532
SERVER_PORT=18743
GW_PORT=22700
URL="http://127.0.0.1:$SERVER_PORT"
SPACE=stand
DOMAIN=stand.test
AGENT_POLL_SECS=10

PG_NAME=jafari-stand-pg
PG_VOLUME=jafari-stand-pgdata
IMAGE=jafari-stand-sshd:latest
# name:port:agent:passwords — containers are jafari-stand-<name>.
TARGETS=(web:22701:yes:no billing:22702:yes:no app:22703:yes:no legacy:22704:no:yes)
OPS_USER=ops
OPS_PASSWORD='Stand-ops-2026!'

# login:role:display name — the password is Stand-<login>-2026!
PEOPLE=(
  "owner:owner:Ольга Орлова"
  "admin:admin:Андрей Смирнов"
  "auditor:auditor:Вера Ким"
  "approver:member:Тимур Ахметов"
  "alice:member:Алиса Новикова"
  "bob:member:Борис Ли"
)
password_of() { echo "Stand-$1-2026!"; }
initial_of() { echo "Initial-$1-2026!"; }
email_of() { echo "$1@$DOMAIN"; }

say() { echo "# $*"; }
die() { echo "stand: $*" >&2; exit 1; }
wait_for() { # <seconds> <command…>
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

load_env() {
  mkdir -p "$STATE" "$RUN" "$LOGS" "$STATE/browsers" "$STATE/keys" "$STATE/clients" "$STATE/gateway"
  chmod 700 "$STATE"
  if [ ! -f "$STATE/env" ]; then
    {
      echo "STAND_PG_PASSWORD=$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
      echo "STAND_SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
      echo "STAND_TARGET=${CARGO_TARGET_DIR:-$ROOT/target}"
    } >"$STATE/env"
    chmod 600 "$STATE/env"
  fi
  # shellcheck disable=SC1091
  . "$STATE/env"
  TARGET="${CARGO_TARGET_DIR:-$STAND_TARGET}"
  SERVER_BIN="$TARGET/debug/jafari-team-server"
  AGENT_BIN="$TARGET/debug/jafari-team-agent"
  GATEWAY_BIN="$TARGET/debug/jafari-team-gateway"
  CLIENT_BIN="$TARGET/debug/examples/team_e2e"
  ADMIN_DIST="$ROOT/apps/team-admin/dist"
  export JAFARI_TEAM_LISTEN="127.0.0.1:$SERVER_PORT"
  export JAFARI_TEAM_PUBLIC_URL="$URL"
  export JAFARI_TEAM_DATABASE_URL="postgres://postgres:$STAND_PG_PASSWORD@127.0.0.1:$PG_PORT/jafari_team"
  export JAFARI_TEAM_SECRET="$STAND_SECRET"
  export JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS="$AGENT_POLL_SECS"
  export JAFARI_TEAM_ADMIN_DIR="$ADMIN_DIST"
  export TEAMCTL_URL="$URL"
}

# ── the "browser" of each person (cookie, CSRF token, authenticator) ──
ctl_as() { # <login> <teamctl command…>
  local login=$1
  shift
  TEAMCTL_STATE="$STATE/browsers/$login.json" python3 -B "$HERE/teamctl.py" "$@"
}
api_as() { # <login> <METHOD> <path> [json]
  local login=$1
  shift
  ctl_as "$login" api "$@"
}
# raw_as <login> <METHOD> <path> [json] -> "<status>" on line 1, the body after it
raw_as() {
  local login=$1
  shift
  ctl_as "$login" raw "$@" --cookie --header 'x-csrf-token:@csrf'
}
# A browser session of that person, signing in again when the old one ended.
browser() { # <login>
  if ! ctl_as "$1" api GET /api/v1/me >/dev/null 2>&1; then
    ctl_as "$1" again "$(email_of "$1")" "$(password_of "$1")" >/dev/null
  fi
}

# ── host processes: only what this script started ──
proc_pid() { # <name> <binary> -> the pid, when it is alive and still that binary
  local pid exe
  pid="$(cat "$RUN/$1.pid" 2>/dev/null)" || return 1
  [ -n "$pid" ] || return 1
  exe="$(readlink "/proc/$pid/exe" 2>/dev/null)" || return 1
  [ "${exe% (deleted)}" = "$(readlink -f "$2")" ] || [ "${exe% (deleted)}" = "$2" ] || return 1
  echo "$pid"
}
proc_start() { # <name> <binary> [args…]  (stdout and stderr to logs/<name>.log)
  local name=$1
  shift
  setsid nohup "$@" >>"$LOGS/$name.log" 2>&1 </dev/null &
  echo $! >"$RUN/$name.pid"
}
proc_stop() { # <name> <binary>
  local pid
  if pid="$(proc_pid "$1" "$2")"; then
    kill "$pid" 2>/dev/null || true
    wait_for 15 sh -c "! kill -0 $pid 2>/dev/null" || kill -9 "$pid" 2>/dev/null || true
    say "stopped $1 (pid $pid)"
  fi
  rm -f "$RUN/$1.pid"
}

# ── build ──
build_rust() {
  say "building debug binaries into $TARGET (server, agent, gateway, client core example)…"
  (cd "$ROOT" && export CARGO_TARGET_DIR="$TARGET" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" &&
    cargo build --quiet -p jafari-team-server -p jafari-team-agent -p jafari-team-gateway &&
    cargo build --quiet -p jafari-core --example team_e2e)
}
build_admin() {
  say "building the web admin (apps/team-admin, production build)…"
  (
    cd "$ROOT"
    if [ -s "$HOME/.nvm/nvm.sh" ]; then
      set +u
      # shellcheck disable=SC1091
      . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null
      set -u
    fi
    pnpm --filter @jafari-terminal/team-admin build >"$LOGS/admin-build.log" 2>&1
  ) || { tail -20 "$LOGS/admin-build.log"; die "the web admin did not build (log: $LOGS/admin-build.log)"; }
}
build_image() {
  say "building the target image $IMAGE…"
  docker build -q -t "$IMAGE" --build-arg OPS_PASSWORD="$OPS_PASSWORD" "$HERE/stand" >/dev/null
}
ensure_built() {
  local bin
  for bin in "$SERVER_BIN" "$AGENT_BIN" "$GATEWAY_BIN" "$CLIENT_BIN"; do
    [ -x "$bin" ] || { build_rust; break; }
  done
  [ -f "$ADMIN_DIST/index.html" ] || build_admin
  docker image inspect "$IMAGE" >/dev/null 2>&1 || build_image
}

# ── containers: only these names ──
container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
pg_ready() { docker exec "$PG_NAME" pg_isready -q -h 127.0.0.1 -U postgres -d jafari_team; }
pg_up() {
  if docker container inspect "$PG_NAME" >/dev/null 2>&1; then
    container_running "$PG_NAME" || docker start "$PG_NAME" >/dev/null
  else
    docker run -d --name "$PG_NAME" --label jafari.stand=1 -p "127.0.0.1:$PG_PORT:5432" \
      -v "$PG_VOLUME:/var/lib/postgresql/data" \
      -e POSTGRES_PASSWORD="$STAND_PG_PASSWORD" -e POSTGRES_DB=jafari_team postgres:16-alpine >/dev/null
  fi
  wait_for 90 pg_ready || die "PostgreSQL ($PG_NAME) did not start"
}
target_up() { # <name> <port> <agent> <passwords>
  local c="jafari-stand-$1" args
  if docker container inspect "$c" >/dev/null 2>&1; then
    container_running "$c" || docker start "$c" >/dev/null
  else
    args=(-d --name "$c" --network host --label jafari.stand=1
      -e SSH_PORT="$2" -e STAND_PASSWORDS="$4" -e STAND_MOTD="Jafari Teams stand: $1 (127.0.0.1:$2)"
      -v "jafari-stand-$1-ssh:/etc/ssh" -v "jafari-stand-$1-home:/home")
    if [ "$3" = yes ]; then
      args+=(-v "jafari-stand-$1-agent:/var/lib/jafari-team-agent" -v "$AGENT_BIN:/usr/bin/jafari-team-agent:ro")
    fi
    docker run "${args[@]}" "$IMAGE" >/dev/null
  fi
  wait_for 30 port_open "$2" || die "sshd of $c does not listen on 127.0.0.1:$2"
}
each_target() { # <function> — called with name port agent passwords
  local t name port agent passwords
  for t in "${TARGETS[@]}"; do
    IFS=: read -r name port agent passwords <<<"$t"
    "$1" "$name" "$port" "$agent" "$passwords"
  done
}
target_port() { # <name>
  local t
  for t in "${TARGETS[@]}"; do
    case "$t" in "$1":*) echo "$t" | cut -d: -f2 ;; esac
  done
}

server_up() {
  if proc_pid server "$SERVER_BIN" >/dev/null; then return; fi
  port_open "$SERVER_PORT" && die "127.0.0.1:$SERVER_PORT is taken by something else"
  # The database is not reachable for a moment after pg_isready on a first start.
  wait_for 30 "$SERVER_BIN" migrate || die "jafari-team-server migrate"
  if [ ! -f "$STATE/initialized" ]; then
    JAFARI_TEAM_INIT_OWNER_PASSWORD="$(initial_of owner)" "$SERVER_BIN" init \
      --space "$SPACE" --name "Jafari Teams Stand" --owner-email "$(email_of owner)" --owner-login owner \
      --owner-name "Ольга Орлова" >"$LOGS/init.log" 2>&1 || { cat "$LOGS/init.log"; die "jafari-team-server init"; }
    touch "$STATE/initialized"
  fi
  proc_start server "$SERVER_BIN" serve
  wait_for 30 curl -fsS -o /dev/null "$URL/readyz" || { tail -20 "$LOGS/server.log"; die "jafari-team-server serve"; }
}
gateway_up() {
  [ -f "$STATE/gateway/state/token" ] || return 0
  if proc_pid gateway "$GATEWAY_BIN" >/dev/null; then return; fi
  port_open "$GW_PORT" && die "127.0.0.1:$GW_PORT is taken by something else"
  JAFARI_GATEWAY_LOG=info,russh=warn proc_start gateway "$GATEWAY_BIN" --config "$STATE/gateway/gateway.toml" run
  wait_for 20 port_open "$GW_PORT" || { tail -20 "$LOGS/gateway.log"; die "the gateway does not listen"; }
}

cmd_up() {
  load_env
  ensure_built
  pg_up
  server_up
  each_target target_up
  gateway_up
  if [ ! -f "$STATE/seeded" ]; then
    if [ -f "$STATE/seed-started" ]; then
      die "an earlier seeding stopped half way (log: $LOGS/seed.log); run: $0 reset"
    fi
    touch "$STATE/seed-started"
    # shellcheck source=tests/teams-e2e/stand/seed.sh
    . "$HERE/stand/seed.sh"
    seed_all
    touch "$STATE/seeded"
  fi
  cmd_status
}

cmd_down() {
  load_env
  proc_stop gateway "$GATEWAY_BIN"
  proc_stop server "$SERVER_BIN"
  local t name
  for t in "${TARGETS[@]}"; do
    name="jafari-stand-${t%%:*}"
    if docker container inspect "$name" >/dev/null 2>&1; then
      docker rm -f "$name" >/dev/null && say "removed container $name"
    fi
  done
  if docker container inspect "$PG_NAME" >/dev/null 2>&1; then
    docker stop -t 20 "$PG_NAME" >/dev/null && docker rm "$PG_NAME" >/dev/null && say "removed container $PG_NAME"
  fi
  say "down; the data is kept (docker volumes jafari-stand-*, $STATE)"
}

cmd_reset() {
  load_env
  local keep="$TARGET" t name
  cmd_down
  for t in "${TARGETS[@]}"; do
    name="jafari-stand-${t%%:*}"
    docker volume rm -f "$name-ssh" "$name-home" "$name-agent" >/dev/null 2>&1 || true
  done
  docker volume rm -f "$PG_VOLUME" >/dev/null 2>&1 || true
  case "$STATE" in
    "" | / | "$HOME" | "$HOME/") die "refusing to wipe $STATE" ;;
  esac
  rm -rf "$STATE"
  say "data wiped"
  CARGO_TARGET_DIR="$keep" cmd_up
}

# ── status ──
ROW_FAILED=0
row() { # <ok|FAIL|note> <what> <detail>
  printf '  %-5s %-34s %s\n' "$1" "$2" "$3"
  if [ "$1" = FAIL ]; then ROW_FAILED=$((ROW_FAILED + 1)); fi
}
check_row() { # <what> <detail> <command…>
  local what=$1 detail=$2
  shift 2
  if "$@" >/dev/null 2>&1; then row ok "$what" "$detail"; else row FAIL "$what" "$detail"; fi
}
status_target() { # name port agent passwords
  local c="jafari-stand-$1"
  target_ok() { docker exec "$c" test -f /run/sshd.pid && port_open "$2"; }
  check_row "target $1" "container $c, sshd 127.0.0.1:$2" target_ok "$1" "$2"
  if [ "$3" = yes ]; then
    check_row "  agent on $1" "jafari-team-agent status" docker exec "$c" jafari-team-agent status
  elif docker exec "$c" test -f /etc/ssh/sshd_config.d/50-jafari-team.conf 2>/dev/null; then
    row note "  $1 is prepared" "team files are there (undo: $0 legacy clean)"
  else
    row note "  $1 is not prepared" "agentless, for «Подготовить сервер»"
  fi
}
cmd_status() {
  load_env
  ROW_FAILED=0
  echo "Jafari Teams stand — state in $STATE"
  check_row "PostgreSQL" "container $PG_NAME, 127.0.0.1:$PG_PORT" pg_ready
  local pid
  if pid="$(proc_pid server "$SERVER_BIN")"; then row ok "Team Server process" "pid $pid"; else row FAIL "Team Server process" "not running"; fi
  check_row "Team Server /healthz" "$URL/healthz" sh -c "[ \"\$(curl -fsS '$URL/healthz')\" = ok ]"
  check_row "Team Server /readyz" "$URL/readyz" sh -c "curl -fsS '$URL/readyz' | jq -e '.status == \"ok\"'"
  check_row "web admin" "$URL/signin" sh -c "curl -fsS '$URL/signin' | grep -qi '<!doctype html'"
  if pid="$(proc_pid gateway "$GATEWAY_BIN")"; then row ok "SSH gateway process" "pid $pid"; else row FAIL "SSH gateway process" "not running"; fi
  check_row "SSH gateway port" "127.0.0.1:$GW_PORT" port_open "$GW_PORT"
  each_target status_target
  if [ -f "$STATE/seeded" ]; then
    row ok "content" "seeded ($(grep -c '^OK' "$STATE/seed-report.txt" 2>/dev/null || true) items, $(grep -c '^FAILED' "$STATE/seed-report.txt" 2>/dev/null || true) failed: $STATE/seed-report.txt)"
  else
    row FAIL "content" "not seeded"
  fi
  echo
  if [ "$ROW_FAILED" -eq 0 ]; then
    echo "All up. Web admin: $URL   Team address for Terminal: $URL"
    echo "Accounts and TOTP codes: $0 accounts"
  else
    echo "$ROW_FAILED check(s) failed. Logs: $LOGS"
    return 1
  fi
}

# ── accounts ──
totp_json() { python3 -B "$HERE/stand/standctl.py" totp "$STATE/browsers/$1.json" "$(email_of "$1")"; }
cmd_totp() {
  load_env
  local login=${1:-}
  [ -n "$login" ] || die "usage: $0 totp <login>   (owner, admin, auditor, approver, alice, bob)"
  [ -f "$STATE/browsers/$login.json" ] || die "no such person on the stand: $login"
  local j
  j="$(totp_json "$login")"
  echo "$(email_of "$login")  password: $(password_of "$login")"
  echo "TOTP code now: $(jq -r .code <<<"$j")  (good for $(jq -r .validForSecs <<<"$j") s; the next one: $(jq -r .next <<<"$j"))"
  echo "TOTP secret (Base32): $(jq -r .secret <<<"$j")"
  echo "otpauth://totp/Jafari%20Teams%20Stand:$(email_of "$login")?secret=$(jq -r .secret <<<"$j")&issuer=Jafari%20Teams%20Stand"
  echo "A code works once: after a sign-in wait for the next one."
}
cmd_accounts() {
  load_env
  local p login role name j
  printf '%-22s %-9s %-22s %-8s %s\n' "E-MAIL (LOGIN)" "ROLE" "PASSWORD" "TOTP" "NAME"
  for p in "${PEOPLE[@]}"; do
    IFS=: read -r login role name <<<"$p"
    if [ -f "$STATE/browsers/$login.json" ] && j="$(totp_json "$login" 2>/dev/null)"; then
      printf '%-22s %-9s %-22s %-8s %s\n' "$(email_of "$login")" "$role" "$(password_of "$login")" "$(jq -r .code <<<"$j")" "$name"
    else
      printf '%-22s %-9s %-22s %-8s %s\n' "$(email_of "$login")" "$role" "$(password_of "$login")" "-" "$name (not set up)"
    fi
  done
  echo
  echo "TOTP codes change every 30 s and work once; secrets: $0 totp <login>"
  echo "Personal login of the agentless target (127.0.0.1:$(target_port legacy)): $OPS_USER / $OPS_PASSWORD (sudo with the same password)"
}

# ── small repeatable demos (the seeded ones age: a request expires in 24 h) ──
seed_value() { jq -r "$1" "$STATE/seed.json"; }
known_hosts() {
  local ca t
  ca="$(seed_value .hostCa)"
  {
    printf '@cert-authority [127.0.0.1]:%s %s\n' "$GW_PORT" "$ca"
    for t in "${TARGETS[@]}"; do printf '@cert-authority [127.0.0.1]:%s %s\n' "$(echo "$t" | cut -d: -f2)" "$ca"; done
  } >"$STATE/keys/known_hosts"
}
# One interactive, recorded session of alice through the gateway with plain
# OpenSSH (her certificate as a Terminal would get it) on a 100x30 terminal,
# typed like a person types, so that the recording is worth watching.
recorded_session() { # <server name> <line>…
  local server=$1
  shift
  known_hosts
  TEAMCTL_STATE="$STATE/browsers/alice.json" python3 -B "$HERE/stand/standctl.py" cert \
    "$(email_of alice)" "$(password_of alice)" "$STATE/keys/alice-openssh" alice-openssh >/dev/null
  printf '%s\n' "$@" | python3 -B "$HERE/stand/standctl.py" typed 100 30 \
    ssh -F /dev/null -i "$STATE/keys/alice-openssh/id_ed25519" \
    -o CertificateFile="$STATE/keys/alice-openssh/id_ed25519-cert.pub" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$STATE/keys/known_hosts" -o ConnectTimeout=10 \
    -o LogLevel=ERROR -p "$GW_PORT" -l "deploy%$server" 127.0.0.1
}
file_request() { # <login> <seconds> <reason> -> the request's id
  browser "$1"
  api_as "$1" POST /api/v1/access/requests "$(jq -nc --argjson s "$2" --arg r "$3" \
    '{environment:"production",groupId:null,durationSecs:$s,reason:$r}')" | jq -r '.id'
}
cmd_demo() {
  load_env
  [ -f "$STATE/seeded" ] || die "the stand is not seeded"
  local what=${1:-}
  shift || true
  case "$what" in
    request)
      local id
      id="$(file_request bob 3600 "INC-$(date +%H%M): проверить очередь биллинга на billing-db")"
      say "bob asked for Production for 1 h — pending (request $id); decide it as approver, admin or owner"
      ;;
    grant)
      local id
      id="$(file_request alice 28800 "CHG-$(date +%H%M): плановые работы на billing-db")"
      browser approver
      api_as approver POST "/api/v1/access/requests/$id/decide" '{"approve":true,"comment":"стенд: одобрено"}' >/dev/null
      say "alice has Production for 8 h (request $id, approved by approver)"
      ;;
    session)
      local server=${1:-app-test}
      recorded_session "$server" 'hostname && uptime' 'df -h / | tail -n 2' 'ls -la /etc/ssh/jafari-team' \
        'echo "проверка завершена"' >/dev/null
      say "one more recorded session of alice on $server (through the gateway): see Recordings in the web admin"
      ;;
    bypass)
      ssh -F /dev/null -i "$STATE/keys/legacy_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no \
        -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -p "$(target_port web)" legacy@127.0.0.1 'sleep 3; true'
      say "a login to web with a plain key (not a team certificate): sshd.accepted.bypass + a notification within ~${AGENT_POLL_SECS} s"
      ;;
    *) die "usage: $0 demo request|grant|session [app-test|billing-db]|bypass" ;;
  esac
}

# ── the agentless target: honest ways to break and to repeat «Подготовить сервер» ──
cmd_legacy() {
  load_env
  local c=jafari-stand-legacy
  case "${1:-}" in
    state)
      docker exec "$c" sh -c 'ls -l /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
        /etc/ssh/ssh_host_ed25519_key-cert.pub 2>&1; echo; chage -l deploy | grep -i "account expires"'
      ;;
    lock)
      docker exec "$c" chage -E 0 deploy
      say "the account deploy on legacy is expired now: sshd refuses every login as deploy, so the test login of «Подготовить сервер» fails and the change must be rolled back (undo: $0 legacy unlock)"
      ;;
    unlock)
      docker exec "$c" chage -E -1 deploy
      say "the account deploy on legacy works again"
      ;;
    clean)
      docker exec "$c" sh -c 'rm -rf /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
        /etc/ssh/ssh_host_ed25519_key-cert.pub /var/tmp/jafari-team-prep && sshd -t && kill -HUP "$(cat /run/sshd.pid)"'
      say "legacy is not prepared again (team files removed, sshd reloaded)"
      ;;
    *) die "usage: $0 legacy state|lock|unlock|clean" ;;
  esac
}

# ── the ports as a program on Windows sees them (WSL2 localhost forwarding) ──
cmd_wincheck() {
  load_env
  local ps=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe t ports
  [ -x "$ps" ] || die "no Windows PowerShell at $ps (not WSL?)"
  ports="$SERVER_PORT,$GW_PORT"
  for t in "${TARGETS[@]}"; do ports="$ports,$(echo "$t" | cut -d: -f2)"; done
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

cmd_build() {
  load_env
  build_rust
  build_admin
  build_image
  say "built; restart to use it: $0 down && $0 up"
}

case "${1:-}" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
  reset) cmd_reset ;;
  accounts) cmd_accounts ;;
  totp) cmd_totp "${2:-}" ;;
  demo) cmd_demo "${2:-}" "${3:-}" ;;
  legacy) cmd_legacy "${2:-}" ;;
  wincheck) cmd_wincheck ;;
  build) cmd_build ;;
  *) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
