#!/usr/bin/env bash
# Leak drill of the team CAs (D-46) with the real programs:
#
#   PostgreSQL (container) -> jafari-team-server migrate / init / serve
#   -> the owner (browser: cookie + CSRF) adds a server, two members and a
#      policy; an OpenSSH target (container) with jafari-team-agent
#   -> alice gets a certificate from the user CA and logs in with plain
#      OpenSSH `ssh`
#   -> "the user CA key leaked": rotation, the normal retirement is refused
#      while alice's certificate is valid, the emergency retirement is not
#   -> within the agent's poll interval sshd refuses alice's certificate
#      (still unexpired, signed by the retired CA); bob's certificate from the
#      new CA logs in
#   -> the same for the host CA: the agent installs a host certificate of the
#      new CA, a client that trusts only the retired host CA refuses the
#      server, one that trusts the new host CA accepts it
#   -> audit (critical `ca.retire.emergency`) and notifications.
#
# Debug builds only. Two containers (jafari-terminal-teams-ca-pg and
# jafari-terminal-teams-ca-sshd), both on 127.0.0.1 only, both removed on
# exit with every file and process this script creates.
#
#   tests/teams-e2e/ca-leak.sh
#
# Environment: CARGO_TARGET_DIR (default <repo>/target), ports
# JAFARI_CA_E2E_PG_PORT (55462), _SERVER_PORT (18673), _SSH_PORT (22672).
# JAFARI_CA_E2E_KEEP_LOGS=<dir> keeps the logs.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
PG_PORT="${JAFARI_CA_E2E_PG_PORT:-55462}"
SERVER_PORT="${JAFARI_CA_E2E_SERVER_PORT:-18673}"
SSH_PORT="${JAFARI_CA_E2E_SSH_PORT:-22672}"
PG_NAME=jafari-terminal-teams-ca-pg
SSHD_NAME=jafari-terminal-teams-ca-sshd
SSHD_IMAGE=jafari-terminal-teams-e2e-sshd:latest
URL="http://127.0.0.1:$SERVER_PORT"
# The agent's poll interval: the retired CA must be gone from sshd within it
# (plus the time sshd takes to reload).
POLL_SECS=5
WORK="$(mktemp -d -t jafari-terminal-teams-ca-e2e.XXXXXX)"
SERVER_PID=""
PASSED=0
FAILED=0

cleanup() {
  local code=$?
  set +e
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; fi
  if [ -n "${JAFARI_CA_E2E_KEEP_LOGS:-}" ]; then
    mkdir -p "$JAFARI_CA_E2E_KEEP_LOGS"
    docker exec "$SSHD_NAME" cat /var/log/auth.log >"$WORK/sshd-auth.log" 2>/dev/null
    docker exec "$SSHD_NAME" cat /var/log/jafari-team-agent.log >"$WORK/agent.log" 2>/dev/null
    cp "$WORK"/*.log "$JAFARI_CA_E2E_KEEP_LOGS"/ 2>/dev/null
  fi
  docker rm -f -v "$SSHD_NAME" "$PG_NAME" >/dev/null 2>&1
  rm -rf "$WORK"
  echo
  echo "# result: $PASSED passed, $FAILED failed"
  if [ "$code" -ne 0 ]; then
    echo "# the run stopped early (exit $code)"
  elif [ "$FAILED" -ne 0 ]; then
    code=1
  fi
  exit "$code"
}
trap cleanup EXIT

pass() { echo "PASS  $*"; PASSED=$((PASSED + 1)); }
fail() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }
die() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); echo "# cannot continue: $*" >&2; exit 1; }
check() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi
}
eq() {
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', expected '$3')"; fi
}
wait_for() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}

export TEAMCTL_URL="$URL" TEAMCTL_STATE="$WORK/browser-owner.json"
ctl() { python3 "$HERE/teamctl.py" "$@"; }
api() { ctl api "$@"; }
# A member's certificate, the way a Terminal gets one (gwmember.py).
member_cert() { # <login> <dir>
  TEAMCTL_STATE="$WORK/browser-$1.json" python3 "$HERE/gwmember.py" cert \
    "$1@ca-e2e.test" "$MEMBER_INITIAL" "$MEMBER_PASSWORD" "$2"
}
# team_ssh <key dir> <known_hosts> <command>: plain OpenSSH with the team
# certificate; the host is checked against the host CA lines given.
team_ssh() {
  ssh -F /dev/null -i "$1/id_ed25519" -o CertificateFile="$1/id_ed25519-cert.pub" \
    -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$2" -o ConnectTimeout=10 -o LogLevel=ERROR \
    -p "$SSH_PORT" deploy@127.0.0.1 "$3"
}
known_hosts_for() { # <file> <host CA line>…
  local file=$1
  shift
  : >"$file"
  for line in "$@"; do printf '@cert-authority [127.0.0.1]:%s %s\n' "$SSH_PORT" "$line" >>"$file"; done
}
ca_of() { # <kind> <state> <field>
  api GET /api/v1/admin/cas | jq -r --arg k "$1" --arg s "$2" \
    "[.[] | select(.kind == \$k and .state == \$s)][0].$3"
}
signing_ca_of() { ssh-keygen -L -f "$1" | sed -n 's/^ *Signing CA: [^ ]* \(SHA256:[^ ]*\).*/\1/p'; }

echo "# toolchain: $(rustc --version) | $(docker --version) | $(ssh -V 2>&1)"
echo "# building debug binaries (server, agent)…"
(cd "$ROOT" && cargo build --quiet -p jafari-team-server -p jafari-team-agent)
SERVER_BIN="$TARGET/debug/jafari-team-server"
AGENT_BIN="$TARGET/debug/jafari-team-agent"
docker build -q -t "$SSHD_IMAGE" "$HERE/docker" >/dev/null

# ── 1. PostgreSQL and the Team Server ──
docker rm -f -v "$PG_NAME" "$SSHD_NAME" >/dev/null 2>&1 || true
PG_PASSWORD="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
docker run -d --name "$PG_NAME" -p "127.0.0.1:$PG_PORT:5432" \
  -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=jafari_team postgres:16-alpine >/dev/null
wait_for 60 docker exec "$PG_NAME" pg_isready -q -h 127.0.0.1 -U postgres -d jafari_team ||
  die "PostgreSQL did not start"

export JAFARI_TEAM_LISTEN="127.0.0.1:$SERVER_PORT"
export JAFARI_TEAM_PUBLIC_URL="$URL"
export JAFARI_TEAM_DATABASE_URL="postgres://postgres:$PG_PASSWORD@127.0.0.1:$PG_PORT/jafari_team"
JAFARI_TEAM_SECRET="$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
export JAFARI_TEAM_SECRET
export JAFARI_TEAM_AGENT_POLL_INTERVAL_SECS="$POLL_SECS"

OWNER_EMAIL=owner@ca-e2e.test
OWNER_INITIAL="initial-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Aa1"
OWNER_PASSWORD="owner-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Bb2"
MEMBER_INITIAL="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Cc3"
MEMBER_PASSWORD="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Dd4"

wait_for 30 "$SERVER_BIN" migrate || die "jafari-team-server migrate"
JAFARI_TEAM_INIT_OWNER_PASSWORD="$OWNER_INITIAL" "$SERVER_BIN" init \
  --space ca-e2e --name "CA leak drill" --owner-email "$OWNER_EMAIL" --owner-login owner \
  >"$WORK/init.log" 2>&1 || { cat "$WORK/init.log"; die "jafari-team-server init"; }
"$SERVER_BIN" serve >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
wait_for 30 curl -fsS -o /dev/null "$URL/api/v1/meta" || { tail -20 "$WORK/server.log"; die "jafari-team-server serve"; }
pass "Team Server on PostgreSQL: migrate, init, serve"
ctl signin "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" >/dev/null || die "owner sign-in"

# ── 2. catalog: a server, alice and bob with a policy ──
SERVER_ID="$(api POST /api/v1/admin/servers "$(jq -nc --argjson p "$SSH_PORT" \
  '{name:"web-ca",host:"127.0.0.1",port:$p,environment:"testing",groupId:null,
    osUsers:[{user:"deploy",principals:["env-test"]}],notes:"CA leak drill"}')" | jq -r '.id')"
member() {
  api POST /api/v1/admin/members "$(jq -nc --arg l "$1" --arg p "$MEMBER_INITIAL" \
    '{login:$l,email:($l+"@ca-e2e.test"),displayName:$l,role:"member",initialPassword:$p}')" | jq -r '.id'
}
ALICE_ID="$(member alice)"
BOB_ID="$(member bob)"
POLICY_ID="$(api POST /api/v1/admin/policies "$(jq -nc --arg a "$ALICE_ID" --arg b "$BOB_ID" \
  '{name:"Testers",subjects:{memberIds:[$a,$b],roles:[],idpGroups:[]},environments:["testing"],
    groupIds:[],ttlSecs:3600,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" | jq -r '.id')"
for v in "$SERVER_ID" "$ALICE_ID" "$BOB_ID" "$POLICY_ID"; do
  [ -n "$v" ] && [ "$v" != null ] || die "creating the server, members and policy"
done
pass "catalog: server web-ca, members alice and bob, policy (certificates for 1 h)"

# ── 3. the target and its agent ──
docker run -d --name "$SSHD_NAME" --network host -e SSH_PORT="$SSH_PORT" \
  -v "$AGENT_BIN:/usr/bin/jafari-team-agent:ro" "$SSHD_IMAGE" >/dev/null
wait_for 30 docker exec "$SSHD_NAME" test -f /run/sshd.pid || die "sshd in the target container"
ENROLL_TOKEN="$(api POST "/api/v1/admin/servers/$SERVER_ID/enroll" '{}' | jq -r '.token')"
printf '%s\n' "$ENROLL_TOKEN" | docker exec -i "$SSHD_NAME" \
  jafari-team-agent enroll --server "$URL" --token-stdin --insecure-http >"$WORK/enroll.log" 2>&1 ||
  { cat "$WORK/enroll.log"; die "jafari-team-agent enroll"; }
docker exec -d "$SSHD_NAME" sh -c 'exec jafari-team-agent run >>/var/log/jafari-team-agent.log 2>&1'
user_cas_on_target() { docker exec "$SSHD_NAME" cat /etc/ssh/jafari-team/user_ca.pub 2>/dev/null | grep -c '^ssh-' || true; }
agent_applied() {
  docker exec "$SSHD_NAME" test -s /etc/ssh/ssh_host_ed25519_key-cert.pub &&
    [ "$(user_cas_on_target)" = 1 ] &&
    docker exec "$SSHD_NAME" sshd -T | grep -qi '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub'
}
wait_for 30 agent_applied || { docker exec "$SSHD_NAME" cat /var/log/jafari-team-agent.log; die "the agent did not apply its bundle"; }
pass "agent enrolled and applied (one user CA, host certificate, sshd reloaded)"

OLD_HOST_CA="$(ca_of host signing publicKey)"
known_hosts_for "$WORK/kh-old-host-ca" "$OLD_HOST_CA"

# ── 4. alice logs in with a certificate of the user CA ──
ALICE_JSON="$(member_cert alice "$WORK/alice")" || die "alice: certificate"
OLD_USER_FP="$(ca_of user signing fingerprint)"
eq "alice's certificate is signed by the user CA" "$(signing_ca_of "$WORK/alice/id_ed25519-cert.pub")" "$OLD_USER_FP"
eq "alice logs in with it (plain OpenSSH, host certificate checked)" \
  "$(team_ssh "$WORK/alice" "$WORK/kh-old-host-ca" 'id -un' 2>&1)" "deploy"

# ── 5. the user CA key leaked: rotate, then retire the old CA at once ──
api POST /api/v1/admin/cas/rotate '{"kind":"user"}' >/dev/null || die "rotation of the user CA"
OLD_USER_ID="$(ca_of user trust-only id)"
NEW_USER_FP="$(ca_of user signing fingerprint)"
[ -n "$OLD_USER_ID" ] && [ "$OLD_USER_ID" != null ] || die "the previous user CA is not trust-only"
check "during the rotation the agent trusts both user CAs" wait_for $((POLL_SECS * 3 + 10)) \
  sh -c "[ \"\$(docker exec '$SSHD_NAME' cat /etc/ssh/jafari-team/user_ca.pub | grep -c ^ssh-)\" = 2 ]"
eq "…and alice's certificate still logs in" "$(team_ssh "$WORK/alice" "$WORK/kh-old-host-ca" 'id -un' 2>&1)" "deploy"
eq "the normal retirement is refused while alice's certificate is valid (409)" \
  "$(ctl raw POST "/api/v1/admin/cas/$OLD_USER_ID/retire" '{}' --cookie --header 'x-csrf-token:@csrf' | head -1)" "409"
eq "the emergency retirement names the CA by its fingerprint (another one: 400)" \
  "$(ctl raw POST "/api/v1/admin/cas/$OLD_USER_ID/emergency-retire" \
    "$(jq -nc --arg f "$NEW_USER_FP" '{reason:"drill",fingerprint:$f}')" \
    --cookie --header 'x-csrf-token:@csrf' | head -1)" "400"
RETIRED_JSON="$(api POST "/api/v1/admin/cas/$OLD_USER_ID/emergency-retire" \
  "$(jq -nc --arg f "$OLD_USER_FP" '{reason:"E2E drill: user CA key leaked",fingerprint:$f}')")" ||
  die "emergency retirement of the user CA"
RETIRED_AT=$SECONDS
eq "emergency retirement: the CA is retired, alice's certificate was what a normal one waited for" \
  "$(jq -r --arg id "$OLD_USER_ID" '"\([.cas[] | select(.id == $id)][0].state) \(.overridden | map(test("user certificates")) | any)"' <<<"$RETIRED_JSON")" \
  "retired true"

old_cert_refused() { ! team_ssh "$WORK/alice" "$WORK/kh-old-host-ca" true; }
if wait_for $((POLL_SECS * 2 + 10)) old_cert_refused; then
  pass "sshd refuses alice's unexpired certificate of the retired CA ($((SECONDS - RETIRED_AT)) s after the retirement; agent poll ${POLL_SECS} s)"
else
  fail "sshd still accepts a certificate of the retired user CA"
fi
eq "…the agent's trust list has only the new user CA" "$(user_cas_on_target)" "1"
eq "…alice's certificate is not expired: it is the CA that is refused" \
  "$(jq -r '.validBefore > now' <<<"$ALICE_JSON")" "true"
member_cert bob "$WORK/bob" >/dev/null || die "bob: certificate"
eq "bob's new certificate is signed by the new user CA" "$(signing_ca_of "$WORK/bob/id_ed25519-cert.pub")" "$NEW_USER_FP"
eq "…and logs in" "$(team_ssh "$WORK/bob" "$WORK/kh-old-host-ca" 'id -un' 2>&1)" "deploy"

# ── 6. the host CA key leaked ──
api POST /api/v1/admin/cas/rotate '{"kind":"host"}' >/dev/null || die "rotation of the host CA"
OLD_HOST_ID="$(ca_of host trust-only id)"
OLD_HOST_FP="$(ca_of host trust-only fingerprint)"
NEW_HOST_CA="$(ca_of host signing publicKey)"
NEW_HOST_FP="$(ca_of host signing fingerprint)"
api POST "/api/v1/admin/cas/$OLD_HOST_ID/emergency-retire" \
  "$(jq -nc --arg f "$OLD_HOST_FP" '{reason:"E2E drill: host CA key leaked",fingerprint:$f}')" >/dev/null ||
  die "emergency retirement of the host CA"
host_cert_by_new_ca() {
  docker exec "$SSHD_NAME" cat /etc/ssh/ssh_host_ed25519_key-cert.pub >"$WORK/host-cert.pub" &&
    [ "$(signing_ca_of "$WORK/host-cert.pub")" = "$NEW_HOST_FP" ]
}
check "the agent installs a host certificate of the new host CA" wait_for $((POLL_SECS * 2 + 10)) host_cert_by_new_ca
known_hosts_for "$WORK/kh-new-host-ca" "$NEW_HOST_CA"
old_host_refused() { ! team_ssh "$WORK/bob" "$WORK/kh-old-host-ca" true; }
check "a client that trusts only the retired host CA refuses the server" old_host_refused
eq "a client that trusts the new host CA logs in" \
  "$(team_ssh "$WORK/bob" "$WORK/kh-new-host-ca" 'id -un' 2>&1)" "deploy"
eq "the space now trusts one CA of each kind" \
  "$(api GET /api/v1/trust | jq -r '"\(.userCas | length) \(.hostCas | length) \(.hostCas[0] == $ARGS.positional[0])"' \
    --args "$NEW_HOST_CA")" "1 1 true"

# ── 7. audit and notifications ──
eq "audit: two critical ca.retire.emergency records with the reasons, by the owner" \
  "$(api GET '/api/v1/admin/audit?limit=50&kind=ca.retire.emergency' | jq -r \
    '[.items[] | "\(.details.kind):\(.details.by):\(.details.reason | test("E2E drill"))"] | sort | join(" ")')" \
  "host:owner:true user:owner:true"
eq "notifications: ca.retired.emergency, critical, twice" \
  "$(api GET '/api/v1/admin/notifications?kind=ca.retired.emergency' | jq -r '[.[].severity] | join(" ")')" \
  "critical critical"
eq "audit: the hash chain verifies" "$(api GET /api/v1/admin/audit/verify | jq -r '.ok')" "true"
