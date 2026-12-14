# shellcheck shell=bash disable=SC2034
# Shared helpers of tests/teams-e2e/server-checks/*.sh (sourced, not run;
# the constants are used by the scripts that source it).
#
# Every check runs on one user-defined Docker network ($NET): PostgreSQL, the
# Team Server image with its own TLS (ADMIN_GUIDE §5.1) under the name
# `srv-ts`, a client container (the people's side: browser, ssh, Terminal
# core) and whatever the check adds. Names, the network and the volumes all
# start with `srv-`; `cleanup_all` removes them.
#
# Environment:
#   JAFARI_CHECKS_DIR   artefacts kept between runs: the agent build, the
#                       packages, the test CA (default ~/.cache/jafari-team-server-checks)
#   JAFARI_CHECKS_IMAGE the Team Server image (default srv-jafari-team-server:verify,
#                       built from this checkout by `ensure_server_image`)
#   CARGO_TARGET_DIR    where the host build of the team_e2e example lands
#   JAFARI_HEAVY_LOCK   a flock(1) file wrapped around builds (optional)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
E2E="$ROOT/tests/teams-e2e"
DIR="${JAFARI_CHECKS_DIR:-$HOME/.cache/jafari-team-server-checks}"
IMAGE="${JAFARI_CHECKS_IMAGE:-srv-jafari-team-server:verify}"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
NET=srv-checks
PG=srv-pg
TS=srv-ts
CLIENT=srv-client
TS_URL="https://$TS:8443"
SPACE=checks
OWNER_EMAIL=owner@checks.test
OWNER_INITIAL='Initial-owner-2026!'
OWNER_PASSWORD='Checks-owner-2026!'
MEMBER_INITIAL='Initial-member-2026!'
MEMBER_PASSWORD='Checks-member-2026!'
POLL_SECS=5
mkdir -p "$DIR"
LOGS="$DIR/logs"
mkdir -p "$LOGS"

PASSED=0
FAILED=0
pass() { echo "PASS  $*"; PASSED=$((PASSED + 1)); }
fail() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }
die() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); echo "# cannot continue: $*" >&2; exit 1; }
say() { echo "# $*"; }
check() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi
}
eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', expected '$3')"; fi; }
wait_for() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}
summary() {
  echo
  echo "# result: $PASSED passed, $FAILED failed"
  [ "$FAILED" -eq 0 ]
}
heavy() { if [ -n "${JAFARI_HEAVY_LOCK:-}" ]; then flock "$JAFARI_HEAVY_LOCK" "$@"; else "$@"; fi; }

# ── images and builds ──
fixture_image() { # <name> → srv-<name>:checks from docker/<name>
  local tag="srv-$1:checks"
  docker image inspect "$tag" >/dev/null 2>&1 || heavy docker build -q -t "$tag" "$HERE/docker/$1" >/dev/null
  echo "$tag"
}

ensure_server_image() {
  docker image inspect "$IMAGE" >/dev/null 2>&1 && return 0
  say "building $IMAGE from this checkout (ADMIN_GUIDE §3)"
  (cd "$ROOT" && heavy docker build -f deploy/team-server/Dockerfile -t "$IMAGE" .)
}

# The agent as `deploy.sh server` builds it: release, on Ubuntu 20.04 (glibc 2.31), so
# that one binary runs on Ubuntu 20.04+, Debian 11+ and RHEL 9+.
AGENT_BIN="$DIR/agent-target/release/jafari-team-agent"
ensure_agent_build() {
  [ -x "$AGENT_BIN" ] && [ -z "${JAFARI_CHECKS_REBUILD:-}" ] && return 0
  say "building jafari-team-agent (release, Ubuntu 20.04)"
  mkdir -p "$DIR/agent-target"
  heavy docker run --rm --cpus 2 -v "$ROOT:/src:ro" -v "$DIR/agent-target:/target" \
    -v srv-rust-cache:/cache -e CARGO_TARGET_DIR=/target -e CARGO_BUILD_JOBS=2 \
    -e RUSTUP_HOME=/cache/rustup -e CARGO_HOME=/cache/cargo \
    -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    ubuntu:20.04 bash -euc '
      export DEBIAN_FRONTEND=noninteractive PATH=/cache/cargo/bin:$PATH
      apt-get update -qq && apt-get install -y -qq curl ca-certificates build-essential pkg-config >/dev/null
      [ -x /cache/cargo/bin/rustup ] || curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path
      cd /src && cargo build --release --locked -q -p jafari-team-agent
      chown -R "$HOST_UID:$HOST_GID" /target'
}

# deb and rpm with nfpm, exactly as packaging/team-agent/nfpm.yaml says.
ensure_agent_packages() {
  ensure_agent_build
  command -v nfpm >/dev/null || die "nfpm is not installed (https://nfpm.goreleaser.com)"
  local version
  version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/Cargo.toml" | head -1)"
  mkdir -p "$DIR/pkg"
  local stage
  stage="$(mktemp -d)"
  mkdir -p "$stage/dist/team-agent" "$stage/packaging"
  install -m 0755 "$AGENT_BIN" "$stage/dist/team-agent/jafari-team-agent"
  cp -R "$ROOT/packaging/team-agent" "$stage/packaging/team-agent"
  for p in deb rpm; do
    (cd "$stage" && VERSION="$version" NFPM_ARCH=amd64 NFPM_MAINTAINER="Checks <checks@example.test>" \
      nfpm package --config packaging/team-agent/nfpm.yaml --packager "$p" --target "$DIR/pkg/" >/dev/null)
  done
  rm -rf "$stage"
  ls "$DIR/pkg"
}

# ── the test CA and certificates (names of containers on $NET) ──
ensure_tls() {
  local t="$DIR/tls"
  [ -f "$t/srv-hook-rogue.pem" ] && return 0
  mkdir -p "$t"
  (
    cd "$t"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 \
      -subj "/CN=Jafari checks test CA" -keyout ca.key -out ca.pem 2>/dev/null
    # A second CA that nobody trusts: "the wrong CA" of the TLS checks.
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 \
      -subj "/CN=Jafari checks rogue CA" -keyout rogue-ca.key -out rogue-ca.pem 2>/dev/null
    # *-rogue: signed by the CA nobody trusts, under their own name.
    for name in srv-ts srv-tsd srv-kc srv-syslog srv-hook srv-syslog-rogue srv-hook-rogue; do
      local ca=ca
      case "$name" in *-rogue) ca=rogue-ca ;; esac
      openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
        -keyout "$name.key" -out "$name.csr" 2>/dev/null
      printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$name" >"$name.ext"
      openssl x509 -req -in "$name.csr" -CA "$ca.pem" -CAkey "$ca.key" -CAcreateserial -days 30 \
        -extfile "$name.ext" -out "$name.pem" 2>/dev/null
      # PKCS#8 for the Team Server (ADMIN_GUIDE §5.1).
      openssl pkcs8 -topk8 -nocrypt -in "$name.key" -out "$name.key.p8"
      mv "$name.key.p8" "$name.key"
      rm -f "$name.csr" "$name.ext"
    done
    # The roots a container should trust: the system's plus the test CA.
    cat /etc/ssl/certs/ca-certificates.crt ca.pem >roots.pem
    chmod 0644 ./*
  )
}

# ── network, PostgreSQL, Team Server, client ──
ensure_net() {
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
}

PG_PASSWORD_FILE="$DIR/pg-password"
start_pg() { # [image]
  ensure_net
  [ -f "$PG_PASSWORD_FILE" ] || head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' >"$PG_PASSWORD_FILE"
  docker rm -f -v "$PG" >/dev/null 2>&1 || true
  docker run -d --name "$PG" --network "$NET" -e POSTGRES_USER=jafari \
    -e POSTGRES_PASSWORD="$(cat "$PG_PASSWORD_FILE")" -e POSTGRES_DB=jafari_team \
    "${1:-postgres:17-bookworm}" >/dev/null
  wait_for 60 docker exec "$PG" pg_isready -q -h 127.0.0.1 -U jafari -d jafari_team ||
    die "PostgreSQL did not start"
}
database_url() { echo "postgres://jafari:$(cat "$PG_PASSWORD_FILE")@$PG:5432/jafari_team"; }

SECRET_FILE="$DIR/server-secret"
# start_ts [extra docker args…]: the image with its own TLS on 8443.
start_ts() {
  ensure_tls
  [ -f "$SECRET_FILE" ] || head -c 48 /dev/urandom | base64 | tr -d '\n' >"$SECRET_FILE"
  docker rm -f "$TS" >/dev/null 2>&1 || true
  local common=(--network "$NET" -v "$DIR/tls:/tls:ro"
    -e JAFARI_TEAM_DATABASE_URL="$(database_url)" -e JAFARI_TEAM_PUBLIC_URL="$TS_URL"
    -e JAFARI_TEAM_SECRET="$(cat "$SECRET_FILE")" -e JAFARI_TEAM_LISTEN=0.0.0.0:8443
    -e JAFARI_TEAM_TLS_CERT=/tls/srv-ts.pem -e JAFARI_TEAM_TLS_KEY=/tls/srv-ts.key
    -e JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS="$POLL_SECS"
    -e JAFARI_TEAM_INIT_OWNER_PASSWORD="$OWNER_INITIAL")
  if ! docker run --rm "${common[@]}" "$IMAGE" migrate >/dev/null 2>&1; then
    sleep 3
    docker run --rm "${common[@]}" "$IMAGE" migrate >/dev/null || die "jafari-team-server migrate"
  fi
  # init once per database; a second run refuses and changes nothing.
  docker run --rm "${common[@]}" "$IMAGE" init --space "$SPACE" --name "Checks" \
    --owner-email "$OWNER_EMAIL" --owner-login owner >"$LOGS/init.log" 2>&1 || true
  docker run -d --name "$TS" "${common[@]}" "$@" "$IMAGE" serve >/dev/null
  wait_for 60 docker exec "$CLIENT" curl -fsS --cacert /tls/ca.pem "$TS_URL/readyz" ||
    { docker logs "$TS" 2>&1 | tail -20; die "the Team Server did not become ready"; }
}

start_client() {
  ensure_net
  ensure_tls
  local img
  img="$(fixture_image client)"
  docker rm -f "$CLIENT" >/dev/null 2>&1 || true
  # Every run starts with a fresh database: no browser or device state from before.
  # (Files there belong to root of the container: removed from a container too.)
  docker run --rm -v "$DIR:/d" alpine:3 rm -rf /d/client
  mkdir -p "$DIR/client"
  docker run -d --name "$CLIENT" --network "$NET" -v "$DIR/tls:/tls:ro" -v "$E2E:/e2e:ro" \
    -v "$DIR/client:/work" -e SSL_CERT_FILE=/tls/roots.pem "$img" >/dev/null
}

# teamctl.py (the browser helper of run.sh) inside the client container.
ctl() {
  docker exec -e TEAMCTL_URL="$TS_URL" -e TEAMCTL_STATE=/work/browser.json "$CLIENT" \
    python3 /e2e/teamctl.py "$@"
}
api() { ctl api "$@"; }
owner_signin() {
  docker exec "$CLIENT" rm -f /work/browser.json
  if ! ctl signin "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" >/dev/null 2>&1; then
    die "owner sign-in (password change, TOTP enrolment)"
  fi
}

# member_cert <login> <initial password> <new password> <name>: the
# Terminal's sign-in and certificate steps (API.md §3, §4) with plain tools:
# login start → browser approval (teamctl approve) → poll → device key →
# nonce → SSHSIG proof (ssh-keygen -Y sign) → certificate. Leaves
# /work/<name>/{id_ed25519,id_ed25519-cert.pub,session} in the client.
member_cert() {
  docker exec -e TEAMCTL_URL="$TS_URL" -e TEAMCTL_STATE="/work/browser-$4.json" "$CLIENT" \
    bash /e2e/server-checks/member-cert.sh "$@"
}
# member_renew <name>: a new certificate for the same session and device.
member_renew() {
  docker exec -e TEAMCTL_URL="$TS_URL" "$CLIENT" bash /e2e/server-checks/member-cert.sh --renew "$1"
}
# ssh_as <name> <host> <os user> <command…>: OpenSSH with the team
# certificate; the host is checked against the team's host CA.
ssh_as() {
  local name=$1 host=$2 user=$3
  shift 3
  docker exec "$CLIENT" ssh -F /dev/null -i "/work/$name/id_ed25519" \
    -o CertificateFile="/work/$name/id_ed25519-cert.pub" -o IdentitiesOnly=yes \
    -o BatchMode=yes -o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=yes \
    -o ConnectTimeout=10 -o LogLevel=ERROR "$user@$host" "$@"
}
# known_hosts that trusts the team's host CA (what Terminal does).
trust_host_ca() {
  local key
  key="$(api GET /api/v1/admin/cas | jq -r '.[] | select(.kind == "host" and .active) | .publicKey')"
  [ -n "$key" ] || die "no active host CA"
  docker exec "$CLIENT" sh -c "echo '@cert-authority * $key' >/work/known_hosts"
}

cleanup_all() {
  local names
  names="$(docker ps -aq --filter name='^srv-')"
  [ -z "$names" ] || docker rm -f -v $names >/dev/null 2>&1 || true
  docker network rm "$NET" srv-offline >/dev/null 2>&1 || true
}
