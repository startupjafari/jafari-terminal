#!/usr/bin/env bash
# Jafari Terminal Teams on one LAN machine, for hands-on testing from other
# computers of the same network (deploy/lab/README.md).
#
# What runs, all on this machine:
#   - Team Server + PostgreSQL + web admin: Docker Compose, the server's own TLS
#     with a certificate from a lab CA made here, https://<name>[:port]
#   - SSH gateway with session recording: Compose profile `gateway`, port 2222
#   - targets: two Ubuntu containers with sshd + agent (web-01 :2201,
#     db-01 :2202) and one without an agent for «Подготовить сервер»
#     (legacy :2203, password login of `ops`)
#   - optionally this machine itself as a target with the agent as a systemd
#     service (`lab.sh enroll host`); it then edits this machine's sshd.
#
# Production images and binaries are built here from this checkout (release
# builds). Nothing is published; the lab is not hardened: test values only.
#
#   deploy/lab/lab.sh up                  build what is missing, start, first time also init
#   deploy/lab/lab.sh status              what runs and answers
#   deploy/lab/lab.sh info                addresses, owner sign-in, what to do on Windows
#   deploy/lab/lab.sh enroll <web-01|db-01|host>   paste the enrolment token (jte_…)
#   deploy/lab/lab.sh gateway-enroll      paste the gateway token (jtw_…), start the gateway
#   deploy/lab/lab.sh rebuild             rebuild images and the agent after a git pull, restart
#   deploy/lab/lab.sh down                stop; data stays
#   deploy/lab/lab.sh wipe                stop and delete everything of the lab (asks first)
#
# Settings (environment, first `up` only; then kept in $LAB_DIR/lab.env):
#   LAB_DIR (~/jafari-lab), LAB_IP (first address of `hostname -I`),
#   LAB_NAME (team.<hostname>.lan), LAB_HTTPS_PORT (443), LAB_GATEWAY_PORT (2222)
#   LAB_CLOCK_MAX (30): largest accepted clock difference to an outside clock, s
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
export LAB_DIR=${LAB_DIR:-$HOME/jafari-lab}
PROJECT=jafari-lab
SERVER_IMAGE=jafari-team-server:lab
GATEWAY_IMAGE=jafari-team-gateway:lab
TARGET_IMAGE=jafari-lab-target:latest
SPACE=lab
OWNER_EMAIL=owner@lab.test
# name port agent(yes|no) passwords(yes|no)
TARGETS=("web-01 2201 yes no" "db-01 2202 yes no" "legacy 2203 no yes")

say() { printf '\033[1m# %s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die() { printf 'lab: %s\n' "$*" >&2; exit 1; }
rand() { openssl rand -hex "$1"; }

compose() {
  docker compose --project-name "$PROJECT" \
    --project-directory "$ROOT/deploy/team-server" \
    -f "$ROOT/deploy/team-server/docker-compose.yml" -f "$HERE/compose.lab.yml" \
    --env-file "$LAB_DIR/server.env" "$@"
}

need_tools() {
  local t missing=()
  for t in docker openssl curl git; do command -v "$t" >/dev/null || missing+=("$t"); done
  [ ${#missing[@]} -eq 0 ] || die "install first: ${missing[*]}"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose …)"
  docker info >/dev/null 2>&1 || die "this user cannot use Docker (add it to the docker group or run as root)"
}

load_settings() {
  if [ -f "$LAB_DIR/lab.env" ]; then
    # shellcheck disable=SC1091
    . "$LAB_DIR/lab.env"
  else
    LAB_IP=${LAB_IP:-$(hostname -I | awk '{print $1}')}
    LAB_NAME=${LAB_NAME:-team.$(hostname -s).lan}
    LAB_HTTPS_PORT=${LAB_HTTPS_PORT:-443}
    LAB_GATEWAY_PORT=${LAB_GATEWAY_PORT:-2222}
  fi
  [ -n "${LAB_IP:-}" ] || die "cannot tell this machine's LAN address: set LAB_IP"
  export LAB_IP LAB_NAME LAB_HTTPS_PORT LAB_GATEWAY_PORT
  if [ "$LAB_HTTPS_PORT" = 443 ]; then URL="https://$LAB_NAME"; else URL="https://$LAB_NAME:$LAB_HTTPS_PORT"; fi
}

save_settings() {
  mkdir -p "$LAB_DIR"
  chmod 700 "$LAB_DIR"
  [ -f "$LAB_DIR/lab.env" ] && return 0
  cat >"$LAB_DIR/lab.env" <<EOF
LAB_IP=$LAB_IP
LAB_NAME=$LAB_NAME
LAB_HTTPS_PORT=$LAB_HTTPS_PORT
LAB_GATEWAY_PORT=$LAB_GATEWAY_PORT
EOF
}

port_taken() { # <port> — by something that is not ours
  local who
  who=$(ss -Hltnp "sport = :$1" 2>/dev/null || true)
  [ -n "$who" ] && ! printf '%s' "$who" | grep -q -e docker-proxy -e jafari-team
}

check_ports() {
  local p
  for p in "$LAB_HTTPS_PORT" "$LAB_GATEWAY_PORT" 2201 2202 2203; do
    if port_taken "$p" && ! lab_running; then
      die "port $p is taken on this machine (ss -ltnp 'sport = :$p'); pick another (LAB_HTTPS_PORT / LAB_GATEWAY_PORT) or free it"
    fi
  done
}

lab_running() { [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")" ]; }

# Certificates expire and TOTP codes are 30 s: a clock that is off breaks sign-in.
check_clock() {
  local remote now skew
  remote=$(curl -sI --max-time 10 https://github.com | awk -F': ' 'tolower($1)=="date"{print $2}' | tr -d '\r')
  if [ -z "$remote" ]; then note "clock: could not compare with an outside clock (no HTTPS out?)"; return 0; fi
  now=$(date -u +%s)
  skew=$((now - $(date -u -d "$remote" +%s)))
  if [ "${skew#-}" -gt "${LAB_CLOCK_MAX:-30}" ]; then
    printf '\nlab: this machine'"'"'s clock is off by %s s. Certificates and TOTP codes need it within a few seconds.\n' "$skew" >&2
    printf '     Fix NTP (README, «Время»), or set it once now:\n       sudo date -u -s "%s"\n' "$remote" >&2
    exit 1
  fi
  note "clock: off by ${skew} s from an outside clock — fine"
}

ensure_hosts() {
  # Only the agent on this machine needs the name in /etc/hosts; the containers
  # get it with --add-host / extra_hosts.
  if getent hosts "$LAB_NAME" | awk '{print $1}' | grep -qx "$LAB_IP"; then return 0; fi
  say "adding «$LAB_IP $LAB_NAME» to /etc/hosts (sudo)"
  printf '%s %s  # jafari-lab\n' "$LAB_IP" "$LAB_NAME" | sudo tee -a /etc/hosts >/dev/null
}

make_tls() {
  local d="$LAB_DIR/tls"
  [ -f "$d/server.pem" ] && return 0
  # The CA is limited to this one name and address (name constraints, honoured
  # by Windows, browsers and rustls): a computer that trusts it trusts nothing
  # else signed with it. Its key is not needed after this step.
  say "making a lab CA and a certificate for $LAB_NAME and $LAB_IP"
  mkdir -p "$d"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=Jafari Teams lab CA ($(hostname -s))" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;DNS:$LAB_NAME,permitted;IP:$LAB_IP/255.255.255.255" \
    -keyout "$d/ca.key" -out "$d/ca.pem" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$LAB_NAME" \
    -keyout "$d/server.key" -out "$d/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,IP:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' \
    "$LAB_NAME" "$LAB_IP" >"$d/server.ext"
  openssl x509 -req -in "$d/server.csr" -CA "$d/ca.pem" -CAkey "$d/ca.key" -CAcreateserial \
    -days 397 -extfile "$d/server.ext" -out "$d/server.pem" 2>/dev/null
  cp "$d/ca.pem" "$d/ca.crt" # the name Windows opens with a double click
  rm -f "$d/server.csr" "$d/server.ext"
  chmod 600 "$d/ca.key"
  chmod 644 "$d/ca.pem" "$d/ca.crt" "$d/server.pem"
  chmod 600 "$d/server.key"
  chmod 755 "$d"
}

# The server runs as UID 10001 in its image and must read its key: the pair
# goes into a volume owned by that user (no sudo on this machine).
tls_volume() {
  docker run --rm -v "$LAB_DIR/tls:/in:ro" -v jafari-lab-tls:/out alpine:3 sh -euc '
    cp /in/server.pem /in/server.key /out/
    chown 10001:10001 /out/server.pem /out/server.key
    chmod 0600 /out/server.key' >/dev/null
}

make_env() {
  [ -f "$LAB_DIR/server.env" ] && return 0
  local pg secret
  pg=$(rand 20)
  secret=$(rand 32)
  umask 077
  cat >"$LAB_DIR/server.env" <<EOF
# Jafari Teams lab — generated by lab.sh; test values. Keep it to this machine.
JAFARI_TEAM_IMAGE=$SERVER_IMAGE
JAFARI_TEAM_GATEWAY_IMAGE=$GATEWAY_IMAGE
POSTGRES_DB=jafari_team
POSTGRES_USER=jafari_team
POSTGRES_PASSWORD=$pg
JAFARI_TEAM_DATABASE_URL=postgres://jafari_team:$pg@postgres:5432/jafari_team
JAFARI_TEAM_PUBLIC_URL=$URL
JAFARI_TEAM_LISTEN=0.0.0.0:8080
JAFARI_TEAM_BIND=$LAB_IP:$LAB_HTTPS_PORT
JAFARI_TEAM_TLS_CERT=/lab-tls/server.pem
JAFARI_TEAM_TLS_KEY=/lab-tls/server.key
JAFARI_TEAM_SECRET=$secret
LAB_GATEWAY_PORT=$LAB_GATEWAY_PORT
EOF
  umask 022
}

build_images() {
  say "building the Team Server and gateway images (release; the first time takes 15–30 min)"
  compose --profile gateway build
}

build_agent() {
  say "building the agent (release, on Ubuntu 22.04 so that it runs on 22.04 and newer)"
  mkdir -p "$LAB_DIR/bin" "$LAB_DIR/agent-target"
  docker run --rm -v "$ROOT:/src:ro" -v "$LAB_DIR/agent-target:/target" \
    -v jafari-lab-rust:/cache -e CARGO_TARGET_DIR=/target \
    -e RUSTUP_HOME=/cache/rustup -e CARGO_HOME=/cache/cargo \
    -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    ubuntu:22.04 bash -euc '
      export DEBIAN_FRONTEND=noninteractive PATH=/cache/cargo/bin:$PATH
      apt-get update -qq && apt-get install -y -qq curl ca-certificates build-essential pkg-config >/dev/null
      [ -x /cache/cargo/bin/rustup ] || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path
      cd /src && cargo build --release --locked -q -p jafari-team-agent
      chown -R "$HOST_UID:$HOST_GID" /target'
  install -m 0755 "$LAB_DIR/agent-target/release/jafari-team-agent" "$LAB_DIR/bin/jafari-team-agent"
}

build_target_image() {
  say "building the target image (Ubuntu 24.04 + OpenSSH)"
  [ -f "$LAB_DIR/ops-password" ] || (umask 077 && rand 6 | sed 's/^/Ops-/' >"$LAB_DIR/ops-password")
  docker build -q -t "$TARGET_IMAGE" --build-arg "OPS_PASSWORD=$(cat "$LAB_DIR/ops-password")" \
    "$ROOT/tests/teams-e2e/stand" >/dev/null
}

ensure_built() {
  docker image inspect "$SERVER_IMAGE" >/dev/null 2>&1 &&
    docker image inspect "$GATEWAY_IMAGE" >/dev/null 2>&1 || build_images
  [ -x "$LAB_DIR/bin/jafari-team-agent" ] || build_agent
  # The image carries this lab's ops password: a new lab rebuilds it.
  { docker image inspect "$TARGET_IMAGE" >/dev/null 2>&1 && [ -f "$LAB_DIR/ops-password" ]; } || build_target_image
}

target_up() { # name port agent passwords
  local c="jafari-lab-$1"
  if [ -n "$(docker ps -aq --filter "name=^$c\$")" ]; then docker start "$c" >/dev/null; return 0; fi
  local args=(-d --name "$c" --network host --restart unless-stopped --label jafari.lab=1
    -e SSH_PORT="$2" -e SSH_LISTEN=0.0.0.0 -e STAND_PASSWORDS="$4"
    -e STAND_MOTD="Jafari Teams lab: $1 ($LAB_IP:$2)" --add-host "$LAB_NAME:$LAB_IP"
    -v "jafari-lab-$1-ssh:/etc/ssh" -v "jafari-lab-$1-home:/home"
    -v "$LAB_DIR/tls/ca.pem:/lab-tls/ca.pem:ro")
  if [ "$3" = yes ]; then
    args+=(-v "jafari-lab-$1-agent:/var/lib/jafari-team-agent"
      -v "$LAB_DIR/bin/jafari-team-agent:/usr/bin/jafari-team-agent:ro")
  fi
  docker run "${args[@]}" "$TARGET_IMAGE" >/dev/null
}

wait_ready() {
  local i
  for i in $(seq 1 60); do
    if curl -sf --max-time 3 --cacert "$LAB_DIR/tls/ca.pem" --resolve "$LAB_NAME:$LAB_HTTPS_PORT:$LAB_IP" \
      "https://$LAB_NAME:$LAB_HTTPS_PORT/readyz" >/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

cmd_up() {
  need_tools
  load_settings
  save_settings
  check_clock
  check_ports
  make_tls
  tls_volume
  make_env
  ensure_built
  if [ ! -f "$LAB_DIR/init.txt" ]; then
    say "first start: creating the space «$SPACE» and its owner"
    compose up -d postgres
    local pw
    pw="Lab-$(rand 6)"
    (umask 077 && printf '%s\n' "$pw" >"$LAB_DIR/owner-initial-password")
    compose run --rm -T -e JAFARI_TEAM_INIT_OWNER_PASSWORD="$pw" team-server \
      init --space "$SPACE" --name "Jafari Lab" --owner-email "$OWNER_EMAIL" --owner-name "Lab Owner" \
      >"$LAB_DIR/init.txt.tmp" 2>&1 || { cat "$LAB_DIR/init.txt.tmp" >&2; die "init failed"; }
    mv "$LAB_DIR/init.txt.tmp" "$LAB_DIR/init.txt"
    chmod 600 "$LAB_DIR/init.txt"
  fi
  say "starting the Team Server"
  compose up -d
  wait_ready || die "the Team Server does not answer on $URL/readyz: deploy/lab/lab.sh logs"
  if docker volume inspect "${PROJECT}_gateway-state" >/dev/null 2>&1 &&
    [ -f "$LAB_DIR/gateway-enrolled" ]; then
    compose --profile gateway up -d team-gateway
  fi
  say "starting the targets"
  local t
  for t in "${TARGETS[@]}"; do
    # shellcheck disable=SC2086
    target_up $t
  done
  cmd_info
}

cmd_down() {
  load_settings
  [ -f "$LAB_DIR/server.env" ] || die "no lab here ($LAB_DIR)"
  compose --profile gateway stop
  local c
  for c in $(docker ps -q --filter label=jafari.lab=1); do docker stop "$c" >/dev/null; done
  say "stopped; data stays (deploy/lab/lab.sh up starts it again)"
}

row() { printf '  %-4s %-34s %s\n' "$1" "$2" "$3"; }

cmd_status() {
  load_settings
  [ -f "$LAB_DIR/server.env" ] || die "no lab here ($LAB_DIR): deploy/lab/lab.sh up"
  local ok=0 t name port agent _
  say "Jafari Teams lab — $URL"
  if wait_ready_once; then row ok "Team Server" "$URL (readyz)"; else row FAIL "Team Server" "$URL/readyz does not answer"; ok=1; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$PROJECT-postgres-1" 2>/dev/null)" = true ]; then
    row ok PostgreSQL "container $PROJECT-postgres-1"
  else row FAIL PostgreSQL "not running"; ok=1; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$PROJECT-team-gateway-1" 2>/dev/null)" = true ]; then
    row ok "SSH gateway" "$LAB_NAME:$LAB_GATEWAY_PORT"
  elif [ -f "$LAB_DIR/gateway-enrolled" ]; then row FAIL "SSH gateway" "not running"; ok=1
  else row -- "SSH gateway" "not enrolled yet (deploy/lab/lab.sh gateway-enroll)"; fi
  for t in "${TARGETS[@]}"; do
    read -r name port agent _ <<<"$t"
    if [ "$(docker inspect -f '{{.State.Running}}' "jafari-lab-$name" 2>/dev/null)" != true ]; then
      row FAIL "target $name" "container not running"; ok=1; continue
    fi
    if [ "$agent" = no ]; then row ok "target $name" "$LAB_IP:$port, no agent"; continue; fi
    if docker exec "jafari-lab-$name" test -f /var/lib/jafari-team-agent/state.json; then
      row ok "target $name" "$LAB_IP:$port, agent enrolled"
    else row -- "target $name" "$LAB_IP:$port, agent not enrolled (deploy/lab/lab.sh enroll $name)"; fi
  done
  if systemctl is-active -q jafari-team-agent 2>/dev/null; then
    row ok "this machine" "$LAB_IP:22, agent service active"
  else row -- "this machine" "no agent (optional: deploy/lab/lab.sh enroll host)"; fi
  return $ok
}

wait_ready_once() {
  curl -sf --max-time 3 --cacert "$LAB_DIR/tls/ca.pem" --resolve "$LAB_NAME:$LAB_HTTPS_PORT:$LAB_IP" \
    "https://$LAB_NAME:$LAB_HTTPS_PORT/readyz" >/dev/null
}

cmd_info() {
  load_settings
  [ -f "$LAB_DIR/server.env" ] || die "no lab here ($LAB_DIR): deploy/lab/lab.sh up"
  cat <<EOF

Jafari Teams lab
  Admin and team address   $URL
  Owner                    $OWNER_EMAIL / $(cat "$LAB_DIR/owner-initial-password" 2>/dev/null || echo '?')
                           (first sign-in asks for a new password and sets up TOTP)
  SSH gateway              $LAB_NAME:$LAB_GATEWAY_PORT   egress address: $LAB_IP
  Targets                  web-01 $LAB_IP:2201 · db-01 $LAB_IP:2202 (agent)
                           legacy $LAB_IP:2203 (no agent; ops / $(cat "$LAB_DIR/ops-password" 2>/dev/null || echo '?'), sudo)
                           this machine $LAB_IP:22 (optional agent)
  Lab CA certificate       $LAB_DIR/tls/ca.crt

On each Windows computer (once):
  1. hosts (Notepad as administrator, C:\\Windows\\System32\\drivers\\etc\\hosts):
       $LAB_IP $LAB_NAME
  2. the lab CA, in PowerShell:
       scp $(id -un)@$LAB_IP:$LAB_DIR/tls/ca.crt \$env:TEMP\\jafari-lab-ca.crt
       Import-Certificate -FilePath \$env:TEMP\\jafari-lab-ca.crt -CertStoreLocation Cert:\\CurrentUser\\Root
     then restart the browser and Jafari Terminal.
  3. open $URL — the browser must show the page without a certificate warning.

Next: deploy/lab/README.md, «Сценарий».
EOF
}

cmd_enroll() {
  load_settings
  local which=${1:-} token
  [ -n "$which" ] || die "usage: lab.sh enroll <web-01|db-01|host>"
  if [ -t 0 ]; then
    printf 'Enrolment token for %s (jte_…; not shown): ' "$which" >&2
    IFS= read -rs token
    echo >&2
  else
    IFS= read -r token
  fi
  token=$(printf '%s' "$token" | tr -d '[:space:]')
  case "$token" in jte_*) ;; *) die "that is not an enrolment token (it starts with jte_)" ;; esac
  case "$which" in
  host)
    ensure_hosts
    say "installing the agent on this machine as a systemd service (edits this machine's sshd)"
    printf '%s\n' "$token" | sudo sh "$ROOT/packaging/team-agent/install.sh" --server "$URL" --token-stdin \
      --binary "$LAB_DIR/bin/jafari-team-agent" --ca-file "$LAB_DIR/tls/ca.pem"
    ;;
  web-01 | db-01)
    printf '%s\n' "$token" | docker exec -i "jafari-lab-$which" \
      jafari-team-agent enroll --server "$URL" --ca-file /lab-tls/ca.pem --token-stdin
    say "$which enrolled; its agent starts within a few seconds"
    ;;
  *) die "unknown target: $which (web-01, db-01 or host)" ;;
  esac
}

cmd_gateway_enroll() {
  load_settings
  local token
  if [ -t 0 ]; then
    printf 'Gateway token (jtw_…; not shown): ' >&2
    IFS= read -rs token
    echo >&2
  else
    IFS= read -r token
  fi
  token=$(printf '%s' "$token" | tr -d '[:space:]')
  case "$token" in jtw_*) ;; *) die "that is not a gateway token (it starts with jtw_)" ;; esac
  printf '%s\n' "$token" | compose --profile gateway run --rm -T team-gateway \
    enroll --server "$URL" --token-file -
  touch "$LAB_DIR/gateway-enrolled"
  compose --profile gateway up -d team-gateway
  say "gateway enrolled and started on $LAB_NAME:$LAB_GATEWAY_PORT"
}

cmd_rebuild() {
  load_settings
  [ -f "$LAB_DIR/server.env" ] || die "no lab here ($LAB_DIR): deploy/lab/lab.sh up"
  build_images
  build_agent
  build_target_image
  compose up -d
  [ -f "$LAB_DIR/gateway-enrolled" ] && compose --profile gateway up -d team-gateway
  local c
  # Targets pick up the new agent binary on restart (it is bind-mounted).
  for c in $(docker ps -q --filter label=jafari.lab=1); do docker restart "$c" >/dev/null; done
  if systemctl is-active -q jafari-team-agent 2>/dev/null; then
    sudo install -m 0755 "$LAB_DIR/bin/jafari-team-agent" /usr/bin/jafari-team-agent
    sudo systemctl restart jafari-team-agent
  fi
  wait_ready || die "the Team Server does not answer after the rebuild: deploy/lab/lab.sh logs"
  say "rebuilt and restarted"
}

cmd_wipe() {
  load_settings
  printf 'Delete the whole lab: database, CA, recordings, targets, %s? Type «wipe»: ' "$LAB_DIR" >&2
  local answer
  read -r answer
  [ "$answer" = wipe ] || die "nothing deleted"
  [ -f "$LAB_DIR/server.env" ] && compose --profile gateway down -v --remove-orphans || true
  local c v
  for c in $(docker ps -aq --filter label=jafari.lab=1); do docker rm -f "$c" >/dev/null; done
  for v in $(docker volume ls -q | grep '^jafari-lab-' | grep -v '^jafari-lab-rust$'); do docker volume rm "$v" >/dev/null; done
  if systemctl list-unit-files jafari-team-agent.service >/dev/null 2>&1 && [ -f /var/lib/jafari-team-agent/state.json ]; then
    note "the agent on this machine stays: remove it by hand (README, «Убрать агент с этой машины»)"
  fi
  rm -rf "$LAB_DIR"
  if grep -q '# jafari-lab$' /etc/hosts; then sudo sed -i '/# jafari-lab$/d' /etc/hosts; fi
  say "lab deleted (the Rust build cache volume jafari-lab-rust and the images stay; docker image rm / volume rm to free them)"
}

case "${1:-}" in
up) cmd_up ;;
down) cmd_down ;;
status) cmd_status ;;
info) cmd_info ;;
enroll) cmd_enroll "${2:-}" ;;
gateway-enroll) cmd_gateway_enroll ;;
rebuild) cmd_rebuild ;;
wipe) cmd_wipe ;;
logs) load_settings && compose --profile gateway logs --tail 200 "${@:2}" ;;
*) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
