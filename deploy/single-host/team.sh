#!/usr/bin/env bash
# Jafari Team Server on one Linux machine of the company network, for real use
# (deploy/single-host/README.md). The test lab with sample servers is
# deploy/lab; this one is empty until you fill it through the web admin.
#
# What runs here: the Team Server and PostgreSQL in Docker Compose, the
# server's own TLS with a certificate from an internal CA made here and
# limited to this one name and address. No SSH gateway (add it later, §25 of
# docs/teams/ADMIN_GUIDE.md). The server image and the agent are built from this
# checkout, or, with TEAM_FROM=release, taken from the release of its version:
# the image from GHCR, the agent from the GitHub release (checksum checked;
# signatures too when cosign is installed).
#
#   team.sh install          first time: CA and certificate, build, create the space, start, back up
#   team.sh status           what runs and answers (exit code 1 if something is wrong)
#   team.sh info             address, owner sign-in, files for computers and servers
#   team.sh start | stop     start / stop (data stays)
#   team.sh logs [service]   Compose logs (team-server, postgres)
#   team.sh backup           database dump to $TEAM_BACKUP_DIR, old dumps pruned
#   team.sh backup-schedule  daily backup from this user's crontab (02:30)
#   team.sh restore <dump>   replace the database with a backup (asks first)
#   team.sh upgrade          after `git pull`: back up, rebuild, restart, rebuild the agent files
#   team.sh renew-tls        new server certificate from the same CA (no restart needed)
#   team.sh files            write dist/ again (files for computers and servers)
#   team.sh secret           print the server secret, to keep a copy away from this machine
#
# Settings for the first `install` (then kept in $TEAM_DIR/site.env):
#   TEAM_NAME         address employees type, e.g. team.example.local (required)
#   TEAM_SPACE        short name of the space, part of every certificate; can never change (required)
#   TEAM_OWNER_EMAIL  first owner (required); TEAM_OWNER_NAME, TEAM_OWNER_LOGIN (default: part before @)
#   TEAM_DISPLAY_NAME name for people (default: TEAM_SPACE); TEAM_IP (first of `hostname -I`)
#   TEAM_HTTPS_PORT (443)
# Any time: TEAM_DIR (~/jafari-team), TEAM_BACKUP_DIR ($TEAM_DIR/backups),
#   TEAM_BACKUP_KEEP (14 days), TEAM_CLOCK_MAX (30 s), TEAM_BUILD_CPUS (all),
#   TEAM_FROM (build | release; install: build, upgrade: as the running image),
#   TEAM_RELEASE_URL (where release files are: a mirror of the GitHub release downloads)
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
export TEAM_DIR=${TEAM_DIR:-$HOME/jafari-team}
PROJECT=jafari-team
# Where TEAM_FROM=release takes the files (the release of this checkout's version).
RELEASE_REPO=startupjafari/jafari-terminal
RELEASE_URL=${TEAM_RELEASE_URL:-https://github.com/$RELEASE_REPO/releases/download}
RELEASE_IMAGE=ghcr.io/startupjafari/jafari-team-server

say() { printf '\033[1m# %s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
warn() { printf '\033[33m  ! %s\033[0m\n' "$*" >&2; }
die() { printf 'team.sh: %s\n' "$*" >&2; exit 1; }
rand() { openssl rand -hex "$1"; }

compose() {
  docker compose --project-name "$PROJECT" \
    --project-directory "$ROOT/deploy/team-server" \
    -f "$ROOT/deploy/team-server/docker-compose.yml" -f "$HERE/compose.single-host.yml" \
    --env-file "$TEAM_DIR/server.env" "$@"
}

need_tools() {
  local t missing=()
  for t in docker openssl curl git base64; do command -v "$t" >/dev/null || missing+=("$t"); done
  [ ${#missing[@]} -eq 0 ] || die "install first: ${missing[*]}"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose …)"
  docker info >/dev/null 2>&1 || die "this user cannot use Docker (add it to the docker group or run as root)"
}

# ── settings ──

load_settings() {
  if [ -f "$TEAM_DIR/site.env" ]; then
    # shellcheck disable=SC1091
    . "$TEAM_DIR/site.env"
  fi
  TEAM_IP=${TEAM_IP:-$(hostname -I | awk '{print $1}')}
  TEAM_HTTPS_PORT=${TEAM_HTTPS_PORT:-443}
  TEAM_DISPLAY_NAME=${TEAM_DISPLAY_NAME:-${TEAM_SPACE:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN:-${TEAM_OWNER_EMAIL:-}}; TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN%@*}
  TEAM_OWNER_NAME=${TEAM_OWNER_NAME:-$TEAM_OWNER_LOGIN}
  TEAM_BACKUP_DIR=${TEAM_BACKUP_DIR:-$TEAM_DIR/backups}
  TEAM_BACKUP_KEEP=${TEAM_BACKUP_KEEP:-14}
  if [ "$TEAM_HTTPS_PORT" = 443 ]; then URL="https://$TEAM_NAME"; else URL="https://$TEAM_NAME:$TEAM_HTTPS_PORT"; fi
}

need_installed() {
  [ -f "$TEAM_DIR/site.env" ] && [ -f "$TEAM_DIR/server.env" ] ||
    die "no installation in $TEAM_DIR (deploy/single-host/team.sh install)"
  load_settings
}

check_new_settings() {
  [ -n "${TEAM_NAME:-}" ] || die "set TEAM_NAME (the address employees type, e.g. team.example.local)"
  [ -n "${TEAM_SPACE:-}" ] || die "set TEAM_SPACE (short name of the space; it can never change)"
  [ -n "${TEAM_OWNER_EMAIL:-}" ] || die "set TEAM_OWNER_EMAIL (the first owner)"
  [ -n "${TEAM_IP:-}" ] || die "cannot tell this machine's address: set TEAM_IP"
  [[ "$TEAM_NAME" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
    die "TEAM_NAME must be a DNS name in lower case (team.example.local): $TEAM_NAME"
  [[ "$TEAM_SPACE" =~ ^[a-z0-9._-]{1,32}$ ]] ||
    die "TEAM_SPACE: lower-case letters, digits, '-', '_' or '.', at most 32: $TEAM_SPACE"
  [[ "$TEAM_OWNER_LOGIN" =~ ^[A-Za-z0-9._-]{1,32}$ ]] ||
    die "TEAM_OWNER_LOGIN: letters, digits, '-', '_' or '.', at most 32: $TEAM_OWNER_LOGIN"
  [[ "$TEAM_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "TEAM_IP must be an IPv4 address: $TEAM_IP"
  grep -qx "$TEAM_IP" <<<"$(hostname -I | tr ' ' '\n')" || die "$TEAM_IP is not an address of this machine (hostname -I)"
}

# Before the space exists the settings of this run win: an install that
# stopped half-way (clock, port, build) starts over with what was given now.
save_settings() {
  mkdir -p "$TEAM_DIR"
  chmod 700 "$TEAM_DIR"
  local k new
  new=$(
    echo "# Jafari Team Server on this machine — written by team.sh install; do not edit by hand."
    for k in TEAM_NAME TEAM_IP TEAM_HTTPS_PORT TEAM_SPACE TEAM_DISPLAY_NAME TEAM_OWNER_EMAIL \
      TEAM_OWNER_LOGIN TEAM_OWNER_NAME; do
      printf '%s=%q\n' "$k" "${!k}"
    done
  )
  if [ -f "$TEAM_DIR/site.env" ] && [ "$new" != "$(cat "$TEAM_DIR/site.env")" ]; then
    note "settings differ from the unfinished install before: making the CA and configuration again"
    rm -rf "$TEAM_DIR/tls" "$TEAM_DIR/server.env" "$TEAM_DIR/dist"
  fi
  printf '%s\n' "$new" >"$TEAM_DIR/site.env"
}

# install: the values of this run (environment), not an earlier unfinished one.
new_settings() {
  TEAM_IP=${TEAM_IP:-$(hostname -I | awk '{print $1}')}
  TEAM_HTTPS_PORT=${TEAM_HTTPS_PORT:-443}
  TEAM_DISPLAY_NAME=${TEAM_DISPLAY_NAME:-${TEAM_SPACE:-}}
  TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN:-${TEAM_OWNER_EMAIL:-}}; TEAM_OWNER_LOGIN=${TEAM_OWNER_LOGIN%@*}
  TEAM_OWNER_NAME=${TEAM_OWNER_NAME:-$TEAM_OWNER_LOGIN}
  TEAM_BACKUP_DIR=${TEAM_BACKUP_DIR:-$TEAM_DIR/backups}
  TEAM_BACKUP_KEEP=${TEAM_BACKUP_KEEP:-14}
  if [ "$TEAM_HTTPS_PORT" = 443 ]; then URL="https://${TEAM_NAME:-}"; else URL="https://${TEAM_NAME:-}:$TEAM_HTTPS_PORT"; fi
}

# ── checks ──

port_taken() { # <port> — by something that is not ours
  local who
  who=$(ss -Hltnp "sport = :$1" 2>/dev/null || true)
  [ -n "$who" ] && ! grep -q -e docker-proxy -e jafari-team <<<"$who"
}

running() { [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")" ]; }

# Certificates are short and TOTP codes live 30 s: a clock that is off breaks sign-in.
check_clock() {
  local remote now skew
  remote=$(curl -sI --max-time 10 https://github.com | awk -F': ' 'tolower($1)=="date"{print $2}' | tr -d '\r')
  if [ -z "$remote" ]; then warn "clock: could not compare with an outside clock (no HTTPS out?)"; return 0; fi
  now=$(date -u +%s)
  skew=$((now - $(date -u -d "$remote" +%s)))
  if [ "${skew#-}" -gt "${TEAM_CLOCK_MAX:-30}" ]; then
    printf '\nteam.sh: this machine'"'"'s clock is off by %s s. Certificates and TOTP codes need it within a few seconds.\n' "$skew" >&2
    printf '         Fix NTP (README, «Время»), or set it once now:\n           sudo date -u -s "%s"\n' "$remote" >&2
    exit 1
  fi
  if [ "${skew#-}" -gt 5 ]; then
    warn "clock: off by ${skew} s from an outside clock — works, but fix NTP (README, «Время»)"
  else
    note "clock: off by ${skew} s from an outside clock — fine"
  fi
}

# ── TLS ──

make_ca() {
  local d="$TEAM_DIR/tls"
  [ -f "$d/ca.pem" ] && return 0
  # The CA is limited to this one name and address (name constraints, honoured
  # by Windows, browsers and rustls): a computer that trusts it trusts nothing
  # else signed with it, even if its key leaks.
  say "making the internal CA for $TEAM_NAME and $TEAM_IP"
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

make_server_cert() {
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
tls_volume() {
  docker volume inspect jafari-team-tls >/dev/null 2>&1 || docker volume create jafari-team-tls >/dev/null
  docker run --rm -v "$TEAM_DIR/tls:/in:ro" -v jafari-team-tls:/out alpine:3 sh -euc '
    cp /in/server.pem /out/server.pem.new && cp /in/server.key /out/server.key.new
    chown 10001:10001 /out/server.pem.new /out/server.key.new
    chmod 0600 /out/server.key.new
    mv -f /out/server.key.new /out/server.key && mv -f /out/server.pem.new /out/server.pem' >/dev/null
}

cert_days_left() {
  local end
  end=$(openssl x509 -enddate -noout -in "$TEAM_DIR/tls/server.pem" | cut -d= -f2)
  echo $((($(date -u -d "$end" +%s) - $(date -u +%s)) / 86400))
}

# ── server configuration ──

make_env() {
  [ -f "$TEAM_DIR/server.env" ] && return 0
  local pg secret
  pg=$(rand 24)
  secret=$(rand 32)
  (
    umask 077
    cat >"$TEAM_DIR/server.env" <<EOF
# Jafari Team Server — written by team.sh install. Secrets: keep this file to this machine.
# JAFARI_TEAM_SECRET seals the CA keys in the database: keep a copy away from this
# machine and away from the database backups (team.sh secret; ADMIN_GUIDE §12).
JAFARI_TEAM_IMAGE=jafari-team-server:unbuilt
POSTGRES_DB=jafari_team
POSTGRES_USER=jafari_team
POSTGRES_PASSWORD=$pg
JAFARI_TEAM_DATABASE_URL=postgres://jafari_team:$pg@postgres:5432/jafari_team
JAFARI_TEAM_PUBLIC_URL=$URL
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
# installer of the agent files (team.sh info), which knows this server's CA.
make_toml() {
  cat >"$TEAM_DIR/server.toml" <<'EOF'
# Jafari Team Server — written by team.sh. Environment (server.env) wins over this file.
agent_install_command = """sudo sh jafari-team-agent/setup-server.sh <<'JAFARI_TEAM_ENROLL_TOKEN'
{token}
JAFARI_TEAM_ENROLL_TOKEN"""
EOF
  chmod 644 "$TEAM_DIR/server.toml"
}

set_env() { # <key> <value> in server.env
  sed -i "s|^$1=.*|$1=$2|" "$TEAM_DIR/server.env"
}

# The product version of this checkout (Cargo.toml, [workspace.package]).
product_version() {
  awk '/^\[workspace.package\]/ { s = 1; next } /^\[/ { s = 0 }
       s && $1 == "version" { gsub(/"/, "", $3); print $3; exit }' "$ROOT/Cargo.toml"
}

current_image() { sed -n 's/^JAFARI_TEAM_IMAGE=//p' "$TEAM_DIR/server.env"; }

# build (from this checkout) or release (published files of its version).
# Not given: an upgrade keeps where the running image came from.
team_from() {
  local from=${TEAM_FROM:-}
  if [ -z "$from" ]; then
    case "$( [ -f "$TEAM_DIR/server.env" ] && current_image)" in
    "$RELEASE_IMAGE":*) from=release ;;
    *) from=build ;;
    esac
  fi
  echo "$from"
}

image_tag() {
  local v
  if [ "$(team_from)" = release ]; then
    echo "$RELEASE_IMAGE:$(product_version)"
    return 0
  fi
  v=$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || echo local)
  echo "jafari-team-server:$v"
}

# The image a backup was made by: its file name keeps the tag (cmd_backup).
image_of_version() { # <tag>
  if docker image inspect "$RELEASE_IMAGE:$1" >/dev/null 2>&1; then echo "$RELEASE_IMAGE:$1"; else echo "jafari-team-server:$1"; fi
}

# ── builds ──

cpu_limit() { [ -n "${TEAM_BUILD_CPUS:-}" ] && echo "--cpus=$TEAM_BUILD_CPUS" || true; }

build_server() { # <image>
  if [ "$(team_from)" = release ]; then
    pull_server "$1"
    return 0
  fi
  if docker image inspect "$1" >/dev/null 2>&1; then
    note "image $1 is already built"
    return 0
  fi
  say "building the Team Server image $1 (the first time 15–30 min)"
  JAFARI_TEAM_IMAGE=$1 compose build migrate
}

# The released image, its signature checked when cosign is here (ADMIN_GUIDE §3).
pull_server() { # <image>
  say "pulling the Team Server image $1"
  docker pull -q "$1" >/dev/null || die "cannot pull $1 (is $(product_version) released? TEAM_FROM=build builds it here)"
  if command -v cosign >/dev/null; then
    cosign verify "$1" --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github\.com/$RELEASE_REPO/\.github/workflows/team-server-image\.yml@refs/tags/v" \
      >/dev/null || die "the signature of $1 does not verify: not using it"
    note "signature of $1: ok (cosign)"
  else
    warn "cosign is not installed: the signature of $1 is not checked (ADMIN_GUIDE §3)"
  fi
}

# The released agent archive (packaging/team-agent/build-release.sh): checked
# against the release's SHA256SUMS.txt, whose own signature is checked when
# cosign is here (docs/user/VERIFY.md).
fetch_agent() {
  local v out base name dl
  v=$(product_version)
  out="$TEAM_DIR/build"
  base="$RELEASE_URL/v$v"
  name="jafari-team-agent-$v-linux-x86_64.tar.gz"
  say "downloading the agent $v from the release"
  dl=$(mktemp -d)
  local f
  for f in SHA256SUMS.txt SHA256SUMS.txt.sigstore.json "$name"; do
    curl -fsSL -o "$dl/$f" "$base/$f" ||
      { rm -rf "$dl"; die "cannot download $f of $v from $base (TEAM_FROM=build builds the agent here)"; }
  done
  if command -v cosign >/dev/null; then
    cosign verify-blob "$dl/SHA256SUMS.txt" --bundle "$dl/SHA256SUMS.txt.sigstore.json" \
      --certificate-oidc-issuer https://token.actions.githubusercontent.com \
      --certificate-identity-regexp "^https://github\.com/$RELEASE_REPO/\.github/workflows/release\.yml@refs/tags/v" \
      >/dev/null || { rm -rf "$dl"; die "the signature of SHA256SUMS.txt does not verify"; }
    note "signature of SHA256SUMS.txt: ok (cosign)"
  else
    warn "cosign is not installed: only the checksum of the agent is checked"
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

# The agent of this version: built here or downloaded.
get_agent() {
  if [ "$(team_from)" = release ]; then fetch_agent; else rm -f "$TEAM_DIR/build/agent-release"; build_agent; fi
}

build_agent() {
  say "building the agent (release, on Ubuntu 20.04: runs on Ubuntu 20.04+, Debian 11+, RHEL 9+)"
  local out="$TEAM_DIR/build"
  mkdir -p "$out/agent-target"
  # shellcheck disable=SC2046
  docker run --rm $(cpu_limit) -v "$ROOT:/src:ro" -v "$out/agent-target:/target" \
    -v jafari-team-rust:/cache -e CARGO_TARGET_DIR=/target \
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

# LICENSE, NOTICE and THIRD_PARTY_NOTICES.md for the agent archive (ADR-0040):
# the notices script in a Node container, over the dependency graph the agent
# build wrote and the crates in the build cache volume (same paths).
agent_notices() {
  local out="$TEAM_DIR/build"
  # A released archive brings its own notices.
  [ -f "$out/agent-release" ] && return 0
  [ -f "$out/agent-target/cargo-metadata.json" ] || build_agent
  rm -rf "$out/licenses"
  mkdir -p "$out/licenses"
  docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT:/src:ro" -v jafari-team-rust:/cache:ro \
    -v "$out:/out" node:24-bookworm-slim node /src/scripts/third-party-notices.mjs --target agent \
    --cargo-metadata /out/agent-target/cargo-metadata.json --out /out/licenses >/dev/null
}

# dist/: what other machines need. Public files only (the CA certificate, not its key).
make_dist() {
  local d="$TEAM_DIR/dist" b
  say "writing the files for computers and servers to $d"
  mkdir -p "$d"
  b=$(mktemp -d)
  mkdir "$b/jafari-team-agent"
  install -m 0755 "$TEAM_DIR/build/agent-target/release/jafari-team-agent" "$b/jafari-team-agent/jafari-team-agent"
  install -m 0644 "$ROOT/packaging/team-agent/install.sh" "$b/jafari-team-agent/install.sh"
  install -m 0644 "$HERE/setup-server.sh" "$b/jafari-team-agent/setup-server.sh"
  install -m 0644 "$TEAM_DIR/tls/ca.pem" "$b/jafari-team-agent/team-ca.pem"
  agent_notices
  install -m 0644 "$TEAM_DIR/build/licenses/LICENSE" "$TEAM_DIR/build/licenses/NOTICE" \
    "$TEAM_DIR/build/licenses/THIRD_PARTY_NOTICES.md" "$b/jafari-team-agent/"
  printf 'TEAM_NAME=%s\nTEAM_IP=%s\nTEAM_URL=%s\nTEAM_HTTPS_PORT=%s\n' \
    "$TEAM_NAME" "$TEAM_IP" "$URL" "$TEAM_HTTPS_PORT" >"$b/jafari-team-agent/team.env"
  tar -C "$b" -czf "$d/jafari-team-agent.tar.gz.new" --owner=0 --group=0 jafari-team-agent
  mv -f "$d/jafari-team-agent.tar.gz.new" "$d/jafari-team-agent.tar.gz"
  rm -rf "$b"
  install -m 0644 "$TEAM_DIR/tls/ca.pem" "$d/team-ca.crt"
  # A UTF-8 BOM: Windows PowerShell 5.1 reads a script without it as ANSI.
  {
    printf '\xef\xbb\xbf'
    sed -e "s|@@TEAM_NAME@@|$TEAM_NAME|g" -e "s|@@TEAM_IP@@|$TEAM_IP|g" -e "s|@@TEAM_URL@@|$URL|g" \
      -e "s|@@TEAM_CA_B64@@|$(base64 -w0 "$TEAM_DIR/tls/ca.pem")|g" "$HERE/windows-setup.ps1.in"
  } >"$d/windows-setup.ps1"
}

wait_ready() {
  local _
  for _ in $(seq 1 60); do
    ready_once && return 0
    sleep 2
  done
  return 1
}

ready_once() {
  curl -sf --max-time 3 --cacert "$TEAM_DIR/tls/ca.pem" --resolve "$TEAM_NAME:$TEAM_HTTPS_PORT:$TEAM_IP" \
    "https://$TEAM_NAME:$TEAM_HTTPS_PORT/readyz" >/dev/null
}

# ── commands ──

cmd_install() {
  need_tools
  if [ -f "$TEAM_DIR/init.txt" ]; then
    die "already installed in $TEAM_DIR: team.sh start / status / upgrade"
  fi
  new_settings
  check_new_settings
  save_settings
  check_clock
  if port_taken "$TEAM_HTTPS_PORT" && ! running; then
    die "port $TEAM_HTTPS_PORT is taken on this machine (sudo ss -ltnp 'sport = :$TEAM_HTTPS_PORT')"
  fi
  make_ca
  [ -f "$TEAM_DIR/tls/server.pem" ] || make_server_cert
  tls_volume
  make_env
  make_toml
  local image
  image=$(image_tag)
  build_server "$image"
  set_env JAFARI_TEAM_IMAGE "$image"
  if [ "$(team_from)" = release ] || [ ! -x "$TEAM_DIR/build/agent-target/release/jafari-team-agent" ]; then get_agent; fi
  make_dist

  say "creating the space «$TEAM_SPACE» and its owner $TEAM_OWNER_EMAIL"
  compose up -d postgres
  local pw
  pw="Init-$(rand 8)"
  (umask 077 && printf '%s\n' "$pw" >"$TEAM_DIR/owner-initial-password")
  (umask 077 && compose run --rm -T -e JAFARI_TEAM_INIT_OWNER_PASSWORD="$pw" team-server \
    init --space "$TEAM_SPACE" --name "$TEAM_DISPLAY_NAME" --owner-email "$TEAM_OWNER_EMAIL" \
    --owner-login "$TEAM_OWNER_LOGIN" --owner-name "$TEAM_OWNER_NAME" >"$TEAM_DIR/init.txt.tmp" 2>&1) ||
    { cat "$TEAM_DIR/init.txt.tmp" >&2; die "init failed"; }
  mv "$TEAM_DIR/init.txt.tmp" "$TEAM_DIR/init.txt"
  chmod 600 "$TEAM_DIR/init.txt"

  say "starting the Team Server"
  compose up -d
  wait_ready || die "the Team Server does not answer on $URL/readyz: deploy/single-host/team.sh logs"
  # ADMIN_GUIDE §4: a backup right after init, before the first server.
  cmd_backup
  cmd_info
  cat <<EOF

Next, in this order:
  1. Keep a copy of the server secret away from this machine: deploy/single-host/team.sh secret
  2. Daily backups: deploy/single-host/team.sh backup-schedule
  3. Sign in as the owner (above), then «Участники» → add the second owner.
EOF
}

cmd_start() {
  need_installed
  check_clock
  tls_volume
  compose up -d
  wait_ready || die "the Team Server does not answer on $URL/readyz: deploy/single-host/team.sh logs"
  say "running: $URL"
}

cmd_stop() {
  need_installed
  compose stop
  say "stopped; data stays (deploy/single-host/team.sh start)"
}

row() { printf '  %-4s %-14s %s\n' "$1" "$2" "$3"; }

cmd_status() {
  need_installed
  local ok=0 days last
  say "Jafari Team Server — $URL ($(current_image))"
  if ready_once; then row ok "Team Server" "$URL/readyz"; else row FAIL "Team Server" "$URL/readyz does not answer"; ok=1; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$PROJECT-postgres-1" 2>/dev/null)" = true ]; then
    row ok PostgreSQL "container $PROJECT-postgres-1"
  else row FAIL PostgreSQL "not running"; ok=1; fi
  days=$(cert_days_left)
  if [ "$days" -gt 30 ]; then row ok TLS "certificate valid for $days more days"
  else row WARN TLS "certificate ends in $days days: deploy/single-host/team.sh renew-tls"; ok=1; fi
  last=$(find "$TEAM_BACKUP_DIR" -maxdepth 1 -name 'jafari-team-*.dump' -newermt '-2 days' 2>/dev/null | sort | tail -n 1)
  if [ -n "$last" ]; then row ok Backup "$(basename "$last")"
  else row WARN Backup "none in the last 2 days in $TEAM_BACKUP_DIR (team.sh backup, backup-schedule)"; ok=1; fi
  if grep -q '# jafari-team backup$' <<<"$(crontab -l 2>/dev/null || true)"; then row ok Schedule "daily backup in crontab"
  else row -- Schedule "no daily backup (deploy/single-host/team.sh backup-schedule)"; fi
  return $ok
}

cmd_info() {
  need_installed
  cat <<EOF

Jafari Team Server
  Address (web admin and Terminal)  $URL   → $TEAM_IP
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

cmd_backup() {
  need_installed
  local dir=$TEAM_BACKUP_DIR stamp file ver
  mkdir -p "$dir"
  chmod 700 "$dir"
  stamp=$(date -u +%Y%m%d-%H%M%S)
  ver=$(current_image)
  ver=${ver#*:}
  file="$dir/jafari-team-$stamp-$ver.dump"
  # shellcheck disable=SC2016
  (umask 077 && compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$file.tmp") ||
    { rm -f "$file.tmp"; die "pg_dump failed"; }
  compose exec -T postgres pg_restore --list <"$file.tmp" >/dev/null ||
    { rm -f "$file.tmp"; die "the dump does not read back (pg_restore --list)"; }
  mv "$file.tmp" "$file"
  find "$dir" -maxdepth 1 -name 'jafari-team-*.dump' -mtime +"$TEAM_BACKUP_KEEP" -delete
  say "backup: $file ($(du -h "$file" | cut -f1)); restore needs the same version ($ver) and the same server secret"
}

cmd_restore() { # <file.dump>
  need_installed
  local file=${1:-} ver img answer
  [ -n "$file" ] && [ -f "$file" ] || die "usage: team.sh restore <backups/jafari-team-….dump>"
  file=$(cd "$(dirname "$file")" && pwd)/$(basename "$file")
  ver=$(basename "$file" .dump)
  ver=${ver#jafari-team-*-*-}
  img=$(image_of_version "$ver")
  docker image inspect "$img" >/dev/null 2>&1 ||
    die "the backup was made by $img and that image is not here: check out that version and build it (git checkout; team.sh upgrade) or pull it (docker pull $RELEASE_IMAGE:$ver)"
  printf 'Replace the whole database with %s?\nEverything after that moment is lost (a backup of the current state is made first). Type «restore»: ' \
    "$(basename "$file")" >&2
  read -r answer
  [ "$answer" = restore ] || die "nothing changed"
  cmd_backup
  compose stop team-server
  # shellcheck disable=SC2016
  compose exec -T postgres sh -euc '
    psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
      -c "DROP DATABASE \"$POSTGRES_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$POSTGRES_DB\" OWNER \"$POSTGRES_USER\""
    pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' <"$file" ||
    die "restore failed; the backup made just before is in $TEAM_BACKUP_DIR"
  set_env JAFARI_TEAM_IMAGE "$img"
  compose up -d
  wait_ready || die "the Team Server does not answer after the restore: deploy/single-host/team.sh logs team-server"
  say "restored $(basename "$file") on $img. Compare the CA public keys in the admin with $TEAM_DIR/init.txt; repeat revocations made after the backup"
}

cmd_backup_schedule() {
  need_installed
  local line="30 2 * * * TEAM_DIR=$TEAM_DIR $HERE/team.sh backup >>$TEAM_DIR/backup.log 2>&1 # jafari-team backup"
  if grep -q '# jafari-team backup$' <<<"$(crontab -l 2>/dev/null || true)"; then
    say "the daily backup is already in this user's crontab"
    return 0
  fi
  { crontab -l 2>/dev/null || true; echo "$line"; } | crontab -
  say "daily backup at 02:30 added to this user's crontab (log: $TEAM_DIR/backup.log)"
}

cmd_upgrade() {
  need_installed
  check_clock
  local old new
  old=$(current_image)
  new=$(image_tag)
  [ "$old" != "$new" ] || note "same version as running ($new): rebuilding the agent files only"
  cmd_backup
  build_server "$new"
  set_env JAFARI_TEAM_IMAGE "$new"
  make_toml
  compose up -d
  if ! wait_ready; then
    warn "the new version does not answer; back to $old: set JAFARI_TEAM_IMAGE=$old in $TEAM_DIR/server.env,"
    warn "restore the backup above if the migration ran (README, «Восстановление»), team.sh start"
    die "upgrade failed: deploy/single-host/team.sh logs team-server"
  fi
  get_agent
  make_dist
  say "upgraded: $old → $new. Update the agents: copy the new $TEAM_DIR/dist/jafari-team-agent.tar.gz, then"
  note "sudo sh jafari-team-agent/setup-server.sh   (keeps the enrolment, replaces the binary)"
}

cmd_renew_tls() {
  need_installed
  make_server_cert
  tls_volume
  say "new certificate until $(openssl x509 -enddate -noout -in "$TEAM_DIR/tls/server.pem" | cut -d= -f2); the server picks it up within a minute"
}

cmd_secret() {
  need_installed
  cat >&2 <<'EOF'
The server secret seals the CA keys in the database. Whoever has it AND a database
backup can sign in to every server of the team. Keep it in a password manager or
on paper in a safe — never next to the backups, never in mail, chat or git.
EOF
  sed -n 's/^JAFARI_TEAM_SECRET=//p' "$TEAM_DIR/server.env"
}

case "${TEAM_FROM:-}" in '' | build | release) ;; *) die "TEAM_FROM must be build or release: $TEAM_FROM" ;; esac

case "${1:-}" in
install) cmd_install ;;
start) cmd_start ;;
stop) cmd_stop ;;
status) cmd_status ;;
info) cmd_info ;;
backup) cmd_backup ;;
backup-schedule) cmd_backup_schedule ;;
restore) cmd_restore "${2:-}" ;;
upgrade) cmd_upgrade ;;
renew-tls) cmd_renew_tls ;;
secret) cmd_secret ;;
files) need_installed && make_dist ;;
logs) need_installed && compose logs --tail 200 "${@:2}" ;;
*) awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 2 ;;
esac
