#!/usr/bin/env bash
# One light end-to-end run of Jafari Terminal Teams with the real programs:
#
#   PostgreSQL (container) -> jafari-team-server migrate / init / serve
#   -> the owner signs in like a browser (password change, TOTP enrolment,
#      cookie + CSRF) and creates a group, a server, a policy and two members
#   -> an OpenSSH target (container) with jafari-team-agent enroll + run
#   -> the Terminal's own team client and SSH engine (jafari-core example
#      `team_e2e`): browser login, device, certificate, a real SSH session
#   -> the audit log, the policy-less member, access on request approved by
#      a second person and followed by the Terminal on its own, a login that
#      bypasses team certificates and then certificates-only enforcement,
#      revocation that ends an open SSH session, and «Управление командой»
#      (a one-time pass from the owner's Terminal into the web admin).
#
# Debug builds only. Two containers, both reachable on 127.0.0.1 only, both
# removed on exit together with every file and process this script creates.
#
#   tests/teams-e2e/run.sh
#
# Environment: CARGO_TARGET_DIR (default <repo>/target), and the ports
# JAFARI_TEAMS_E2E_PG_PORT (55432), _SERVER_PORT (18643), _SSH_PORT (22622).
# JAFARI_TEAMS_E2E_KEEP_LOGS=<dir> copies the logs there before cleaning up.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
PG_PORT="${JAFARI_TEAMS_E2E_PG_PORT:-55432}"
SERVER_PORT="${JAFARI_TEAMS_E2E_SERVER_PORT:-18643}"
SSH_PORT="${JAFARI_TEAMS_E2E_SSH_PORT:-22622}"
PG_NAME=jafari-terminal-teams-e2e-pg
SSHD_NAME=jafari-terminal-teams-e2e-sshd
SSHD_IMAGE=jafari-terminal-teams-e2e-sshd:latest
URL="http://127.0.0.1:$SERVER_PORT"
POLL_SECS=5
WORK="$(mktemp -d -t jafari-terminal-teams-e2e.XXXXXX)"
SERVER_PID=""
PASSED=0
FAILED=0

cleanup() {
  local code=$?
  set +e
  if [ -n "${CLIENT_PID:-}" ]; then kill "$CLIENT_PID" 2>/dev/null; fi
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; fi
  if [ -n "${JAFARI_TEAMS_E2E_KEEP_LOGS:-}" ]; then
    mkdir -p "$JAFARI_TEAMS_E2E_KEEP_LOGS"
    docker exec "$SSHD_NAME" cat /var/log/auth.log >"$WORK/sshd-auth.log" 2>/dev/null
    docker exec "$SSHD_NAME" cat /var/log/jafari-team-agent.log >"$WORK/agent.log" 2>/dev/null
    cp "$WORK"/*.log "$JAFARI_TEAMS_E2E_KEEP_LOGS"/ 2>/dev/null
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
# A step everything after it depends on.
die() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); echo "# cannot continue: $*" >&2; exit 1; }
# check "<what>" <command…>: PASS when the command succeeds.
check() {
  local what=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi
}
# eq "<what>" <actual> <expected>
eq() {
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', expected '$3')"; fi
}

export TEAMCTL_URL="$URL" TEAMCTL_STATE="$WORK/browser.json"
ctl() { python3 "$HERE/teamctl.py" "$@"; }
api() { ctl api "$@"; }
audit() { api GET "/api/v1/admin/audit?limit=200&$1"; }
# wait_for <seconds> <command…>: polls until the command succeeds.
wait_for() {
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 0.5
  done
}

# ── the Terminal: one long-lived process per signed-in person ──
client_start() { # <name>
  mkdir -p "$WORK/client-$1"
  coproc CLIENT { exec "$TARGET/debug/examples/team_e2e" "$WORK/client-$1" "$URL" 2>>"$WORK/client-$1.log"; }
  client_read ready 20 || die "the Terminal client ($1) did not start"
}
client_send() { echo "$*" >&"${CLIENT[1]}"; }
# client_read <event> <timeout secs>: the JSON line of that event, in $ANSWER.
# (Not printed: a coprocess's descriptors do not exist in a $(…) subshell.)
client_read() {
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
# client_ask <timeout secs> <command…>: sends a command, waits for its answer.
client_ask() {
  local timeout=$1
  shift
  client_send "$*"
  client_read "$1" "$timeout" || ANSWER='{}'
}
client_stop() {
  client_send quit || true
  wait "$CLIENT_PID" 2>/dev/null || true
}
# client_watch <timeout secs> <jq condition>: waits for a `watch` line — what
# the client's own background work reports — that satisfies the condition.
client_watch() {
  local deadline=$((SECONDS + $1)) left
  while left=$((deadline - SECONDS)) && [ "$left" -gt 0 ]; do
    client_read watch "$left" || return 1
    if jq -e "$2" <<<"$ANSWER" >/dev/null 2>&1; then return 0; fi
  done
  return 1
}
# The headers of a GET, without following a redirect (CR removed).
headers_of() { curl -sS -o /dev/null -D - "$@" | tr -d '\r'; }

echo "# toolchain: $(rustc --version) | $(docker --version)"
echo "# building debug binaries (server, agent, client example)…"
(cd "$ROOT" && cargo build --quiet -p jafari-team-server -p jafari-team-agent &&
  cargo build --quiet -p jafari-core --example team_e2e)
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
# The built web admin, when there is one: its routes are then checked too.
ADMIN_DIST="$ROOT/apps/team-admin/dist"
if [ -f "$ADMIN_DIST/index.html" ]; then export JAFARI_TEAM_ADMIN_DIR="$ADMIN_DIST"; fi

OWNER_EMAIL=owner@e2e.test
OWNER_INITIAL="initial-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Aa1"
OWNER_PASSWORD="owner-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Bb2"
MEMBER_INITIAL="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Cc3"
MEMBER_PASSWORD="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Dd4"

# The database is not reachable for a moment after pg_isready on a first start.
wait_for 30 "$SERVER_BIN" migrate || die "jafari-team-server migrate"
pass "jafari-team-server migrate"
JAFARI_TEAM_INIT_OWNER_PASSWORD="$OWNER_INITIAL" "$SERVER_BIN" init \
  --space e2e --name "E2E Space" --owner-email "$OWNER_EMAIL" --owner-login owner \
  >"$WORK/init.log" 2>&1 || { cat "$WORK/init.log"; die "jafari-team-server init"; }
pass "jafari-team-server init (space, two CAs, owner)"
"$SERVER_BIN" serve >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
wait_for 30 curl -fsS -o /dev/null "$URL/api/v1/meta" || { tail -20 "$WORK/server.log"; die "jafari-team-server serve"; }
META="$(curl -fsS "$URL/api/v1/meta")"
eq "meta: API v1, space e2e, local login on" \
  "$(jq -r '"\(.apiVersion) \(.space) \(.localLoginEnabled)"' <<<"$META")" "1 e2e true"

# ── 2. the owner in a browser: password change, TOTP enrolment, cookie + CSRF ──
ctl signin "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" >/dev/null ||
  die "owner sign-in (password change -> TOTP enrolment -> session)"
pass "owner sign-in: forced password change, TOTP enrolment, session cookie, CSRF token"
eq "owner session: role owner" "$(api GET /api/v1/me | jq -r '.member.role')" "owner"
eq "a cookie alone changes nothing (no CSRF token -> 403)" \
  "$(ctl raw POST /api/v1/admin/groups '{"name":"x","principal":null}' --cookie | head -1)" "403"
eq "X-Requested-With is not a CSRF token (403)" \
  "$(ctl raw POST /api/v1/admin/groups '{"name":"x","principal":null}' --cookie \
    --header 'X-Requested-With:jafari-team-admin' | head -1)" "403"
eq "the default session lasts a working day (12 h)" \
  "$(api GET /api/v1/admin/settings | jq -r '.sessionTtlSecs')" "43200"

# ── 3. catalog: group, server, policy, two members ──
GROUP_ID="$(api POST /api/v1/admin/groups '{"name":"Billing","principal":null}' | jq -r '.id')"
SERVER_JSON="$(api POST /api/v1/admin/servers "$(jq -nc --arg g "$GROUP_ID" --argjson p "$SSH_PORT" \
  '{name:"web-e2e",host:"127.0.0.1",port:$p,environment:"testing",groupId:$g,
    osUsers:[{user:"deploy",principals:["env-test"]}],notes:"e2e target"}')")"
SERVER_ID="$(jq -r '.id' <<<"$SERVER_JSON")"
member() { # <login> -> id
  api POST /api/v1/admin/members "$(jq -nc --arg l "$1" --arg p "$MEMBER_INITIAL" \
    '{login:$l,email:($l+"@e2e.test"),displayName:$l,role:"member",initialPassword:$p}')" | jq -r '.id'
}
ALICE_ID="$(member alice)"
BOB_ID="$(member bob)"
POLICY_ID="$(api POST /api/v1/admin/policies "$(jq -nc --arg a "$ALICE_ID" \
  '{name:"Testers",subjects:{memberIds:[$a],roles:[],idpGroups:[]},environments:["testing"],
    groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" | jq -r '.id')"
if [ -n "$GROUP_ID" ] && [ -n "$SERVER_ID" ] && [ -n "$ALICE_ID" ] && [ -n "$BOB_ID" ] && [ -n "$POLICY_ID" ]; then
  pass "admin API as the owner: group, server, policy, members alice and bob"
else
  die "creating the group, server, policy and members"
fi

# ── 4. the target server and its agent ──
docker run -d --name "$SSHD_NAME" --network host -e SSH_PORT="$SSH_PORT" \
  -v "$AGENT_BIN:/usr/bin/jafari-team-agent:ro" "$SSHD_IMAGE" >/dev/null
wait_for 30 docker exec "$SSHD_NAME" test -f /run/sshd.pid || die "sshd in the target container"
echo "# sshd: $(docker exec "$SSHD_NAME" sshd -V 2>&1 | head -1)"

# ── 4a. «Подготовить сервер» (phase 3): this machine before it has an agent ──
# The owner's Terminal (the real client core) prepares the server over an
# SSH login of its own (root with a key), with the rollback exercised by the
# debug-only fault hook: `config` breaks sshd's configuration, `login` makes
# the test login fail.
export JAFARI_TEAM_PREPARE_FAULT_FILE="$WORK/prepare-fault"
PREP_OWNER_ID="$(api GET /api/v1/me | jq -r '.member.id')"
MANUAL_ID="$(api POST /api/v1/admin/servers "$(jq -nc --argjson p "$SSH_PORT" \
  '{name:"web-manual",host:"127.0.0.1",port:$p,environment:"development",groupId:null,
    osUsers:[{user:"deploy",principals:["env-dev"]}],notes:"prepared from Terminal"}')" | jq -r '.id')"
PREP_POLICY_ID="$(api POST /api/v1/admin/policies "$(jq -nc --arg o "$PREP_OWNER_ID" \
  '{name:"Owner on development",subjects:{memberIds:[$o],roles:[],idpGroups:[]},environments:["development"],
    groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" | jq -r '.id')"
[ -n "$MANUAL_ID" ] && [ "$MANUAL_ID" != null ] && [ -n "$PREP_POLICY_ID" ] && [ "$PREP_POLICY_ID" != null ] ||
  die "prepare: the agentless catalog server and the owner's policy"
ssh-keygen -q -t ed25519 -N '' -C prepare-e2e -f "$WORK/root_key"
docker exec -i "$SSHD_NAME" sh -c 'umask 077; mkdir -p /root/.ssh; cat >/root/.ssh/authorized_keys' <"$WORK/root_key.pub"
root_ssh() {
  ssh -F /dev/null -i "$WORK/root_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 -p "$SSH_PORT" root@127.0.0.1 "$@"
}
team_files() {
  docker exec "$SSHD_NAME" sh -c 'ls -d /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
    /etc/ssh/ssh_host_ed25519_key-cert.pub 2>/dev/null | wc -l'
}
prep_state() { docker exec "$SSHD_NAME" sh -c 'ls /var/tmp/jafari-team-prep/pending 2>/dev/null | wc -l'; }
eq "prepare: the administrator's own login works before anything (root, key)" "$(root_ssh id -un 2>&1)" "root"
client_start prep
client_send login
client_read login 30 || die "prepare: the owner's login start"
LOGIN=$ANSWER
ctl approve "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "prepare: approving the owner's Terminal login"
client_read signedIn 60 || die "prepare: the owner's Terminal sign-in did not finish"
client_ask 30 servers
eq "prepare: the owner's catalog has the agentless server (direct)" \
  "$(jq -r --arg s "$MANUAL_ID" '.servers[] | select(.id == $s) | "\(.name) \(.osUsers | join(",")) \(.access // "direct")"' <<<"$ANSWER")" \
  "web-manual deploy direct"
client_ask 60 connect "$MANUAL_ID" deploy 'id -un'
eq "prepare: before it, Terminal refuses the server (no host certificate — no trust on first use)" \
  "$(jq -r '"\(.ok) \(.code)"' <<<"$ANSWER")" "false ssh.team_host_untrusted"
PREPARE="prepare $MANUAL_ID 127.0.0.1 $SSH_PORT root $WORK/root_key"
echo config >"$JAFARI_TEAM_PREPARE_FAULT_FILE"
client_ask 180 $PREPARE
eq "prepare, broken configuration (fault hook): sshd -t refuses it, restored at once" \
  "$(jq -r '"\(.ok) \(.code) \(.details.step) \(.details.rollback)"' <<<"$ANSWER")" \
  "false team.prepare_rolled_back apply done"
eq "…and sshd's own words reach the administrator" \
  "$(jq -r '.details.output | test("JafariTeamNoSuchOption")' <<<"$ANSWER")" "true"
eq "…nothing of it is left on the server, no change is pending" "$(team_files) $(prep_state)" "0 0"
eq "…sshd's configuration is valid and the old login still works" "$(root_ssh 'sshd -t && id -un' 2>&1)" "root"
echo login >"$JAFARI_TEAM_PREPARE_FAULT_FILE"
client_ask 240 $PREPARE
eq "prepare, test login fails (fault hook): rolled back after the second connection" \
  "$(jq -r '"\(.ok) \(.code) \(.details.step) \(.details.rollback)"' <<<"$ANSWER")" \
  "false team.prepare_rolled_back verify done"
eq "…the steps it went through" "$(jq -r '.steps | join(" ")' <<<"$ANSWER")" \
  "check certificate apply verify rollback failed"
eq "…nothing of it is left on the server, no change is pending" "$(team_files) $(prep_state)" "0 0"
eq "…and the old login still works" "$(root_ssh 'sshd -t && id -un' 2>&1)" "root"
rm -f "$JAFARI_TEAM_PREPARE_FAULT_FILE"
client_ask 240 $PREPARE
eq "prepare: plan without blockers, applied, test login as deploy on a second connection" \
  "$(jq -r '"\(.ok) \(.plan.blockers | length) \(.outcome.verifiedAs) \(.steps | join(" "))"' <<<"$ANSWER")" \
  "true 0 deploy check certificate apply verify confirm done"
[ "$(jq -r '.ok' <<<"$ANSWER")" = true ] || echo "# prepare said: $(jq -c 'del(.plan)' <<<"$ANSWER")"
eq "…the files are there with the right modes" \
  "$(docker exec "$SSHD_NAME" stat -c '%a %n' /etc/ssh/jafari-team /etc/ssh/jafari-team/user_ca.pub \
    /etc/ssh/jafari-team/principals/deploy /etc/ssh/jafari-team/revoked.krl \
    /etc/ssh/sshd_config.d/50-jafari-team.conf /etc/ssh/ssh_host_ed25519_key-cert.pub 2>&1 | cut -d' ' -f1 | tr '\n' ' ')" \
  "755 644 644 644 644 644 "
eq "…the principals file is the catalog's" "$(docker exec "$SSHD_NAME" cat /etc/ssh/jafari-team/principals/deploy)" "env-dev"
check "…sshd uses them (sshd -T)" \
  sh -c "docker exec '$SSHD_NAME' sshd -T | grep -qi '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub'"
eq "…no change is left pending (the watchdog is disarmed)" "$(prep_state)" "0"
client_ask 60 connect "$MANUAL_ID" deploy 'id -un'
eq "prepare: the team certificate login works in Terminal (host certificate checked against the host CA)" \
  "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER")" "true deploy"
check "audit: the host certificate was signed for the agentless server by the owner's Terminal session" \
  sh -c "python3 '$HERE/teamctl.py' api GET '/api/v1/admin/audit?limit=50&kind=server.host_certificate.sign&serverId=$MANUAL_ID' | jq -e '[.items[] | select(.details.agentless == true)] | length >= 1'"
# Preparing again renews; a broken renewal must leave the working state.
echo config >"$JAFARI_TEAM_PREPARE_FAULT_FILE"
client_ask 180 $PREPARE
eq "prepare again with a broken configuration: rolled back" \
  "$(jq -r '"\(.ok) \(.code) \(.plan.alreadyPrepared)"' <<<"$ANSWER")" "false team.prepare_rolled_back true"
rm -f "$JAFARI_TEAM_PREPARE_FAULT_FILE"
eq "…to the previous, working files" "$(team_files) $(docker exec "$SSHD_NAME" cat /etc/ssh/jafari-team/principals/deploy)" "3 env-dev"
client_ask 60 connect "$MANUAL_ID" deploy 'id -un'
eq "…the team login still works, and so does the administrator's own" \
  "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER") $(root_ssh id -un 2>&1)" "true deploy root"
client_stop
# The machine now gets an agent (below): back to a clean state.
docker exec "$SSHD_NAME" sh -c 'rm -rf /etc/ssh/jafari-team /etc/ssh/sshd_config.d/50-jafari-team.conf \
  /etc/ssh/ssh_host_ed25519_key-cert.pub /var/tmp/jafari-team-prep /root/.ssh && sshd -t && kill -HUP "$(cat /run/sshd.pid)"' ||
  die "prepare: cleaning the target for the agent"
api DELETE "/api/v1/admin/policies/$PREP_POLICY_ID" >/dev/null || fail "prepare: removing the owner's policy"
api DELETE "/api/v1/admin/servers/$MANUAL_ID" >/dev/null || fail "prepare: removing the agentless catalog server"
sleep 1

ENROLL="$(api POST "/api/v1/admin/servers/$SERVER_ID/enroll" '{}')"
INSTALL_COMMAND="$(jq -r '.installCommand' <<<"$ENROLL")"
ENROLL_TOKEN="$(jq -r '.token' <<<"$ENROLL")"
SERVICE_HALF=" && sudo systemctl enable --now jafari-team-agent"
eq "enrolment: install_command feeds the token to the agent on standard input" "$INSTALL_COMMAND" \
  "sudo jafari-team-agent enroll --server $URL --token-stdin <<'JAFARI_TEAM_ENROLL_TOKEN'$SERVICE_HALF
$ENROLL_TOKEN
JAFARI_TEAM_ENROLL_TOKEN"
check "enrolment: the token is on no command line of install_command" \
  sh -c '! printf "%s" "$1" | grep -E "^(sudo|jafari-team-agent) " | grep -q "$2"' _ "$INSTALL_COMMAND" "$ENROLL_TOKEN"
# Exactly that command, as root (no sudo in the container); plain http to a
# loopback address needs the agent's test-only flag. The container has no
# systemd, so the service half is replaced by starting `run` below.
ENROLL_COMMAND="${INSTALL_COMMAND/$SERVICE_HALF/ --insecure-http}"
ENROLL_COMMAND="${ENROLL_COMMAND#sudo }"
docker exec "$SSHD_NAME" sh -c "$ENROLL_COMMAND" >"$WORK/enroll.log" 2>&1 ||
  { cat "$WORK/enroll.log"; die "jafari-team-agent enroll (token on standard input)"; }
pass "jafari-team-agent enroll: the token read from standard input"
check "an enrolment token works once" \
  sh -c '! docker exec "$1" sh -c "$2" 2>/dev/null' _ "$SSHD_NAME" "${ENROLL_COMMAND/ --insecure-http/ --insecure-http --force}"
# The other way that keeps the token off the command line: a root-only file.
jq -r '.token' <<<"$(api POST "/api/v1/admin/servers/$SERVER_ID/enroll" '{}')" |
  docker exec -i "$SSHD_NAME" sh -c 'umask 077 && cat >/root/enroll-token'
if docker exec "$SSHD_NAME" sh -c "jafari-team-agent enroll --server $URL --token-file /root/enroll-token --insecure-http --force && rm -f /root/enroll-token" \
  >>"$WORK/enroll.log" 2>&1; then
  pass "jafari-team-agent enroll --token-file (re-enrolment with a fresh token)"
else
  cat "$WORK/enroll.log"
  die "jafari-team-agent enroll --token-file"
fi
docker exec -d "$SSHD_NAME" sh -c 'exec jafari-team-agent run >>/var/log/jafari-team-agent.log 2>&1'
agent_applied() {
  docker exec "$SSHD_NAME" test -s /etc/ssh/ssh_host_ed25519_key-cert.pub &&
    docker exec "$SSHD_NAME" test -s /etc/ssh/jafari-team/user_ca.pub &&
    docker exec "$SSHD_NAME" test -s /etc/ssh/jafari-team/principals/deploy &&
    docker exec "$SSHD_NAME" sshd -T | grep -qi '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub'
}
if wait_for 30 agent_applied; then
  pass "jafari-team-agent run: bundle applied (user CA, principals, host certificate, sshd reloaded)"
else
  docker exec "$SSHD_NAME" cat /var/log/jafari-team-agent.log || true
  docker exec "$SSHD_NAME" jafari-team-agent status || true
  die "the agent did not apply the bundle"
fi
eq "agent: principals of deploy" \
  "$(docker exec "$SSHD_NAME" grep -v '^#' /etc/ssh/jafari-team/principals/deploy | tr '\n' ' ')" "env-test "
agent_reported() {
  [ "$(api GET "/api/v1/admin/servers/$SERVER_ID" | jq -r '.agent | "\(.enrolled) \(.hostCertificate) \(.krlVersion != null)"')" = "true true true" ]
}
check "admin sees the agent: enrolled, host certificate, revocation list version" wait_for 20 agent_reported
check "agent status: healthy" docker exec "$SSHD_NAME" jafari-team-agent status

# ── 5. a pending login can be denied ──
STARTED="$(ctl raw POST /api/v1/auth/login/start '{"client":"cli","clientVersion":"e2e"}' | tail -n +2)"
DENY_ID="$(jq -r '.verificationUrl' <<<"$STARTED" | sed 's/.*login=//')"
PAGE="$(ctl page "$(jq -r '.verificationUrl' <<<"$STARTED")" --cookie)"
if ! grep -q "$(jq -r '.userCode' <<<"$STARTED")" <<<"$PAGE" && grep -q 'id="approve-code"' <<<"$PAGE" &&
  grep -q 'id="approve-no"' <<<"$PAGE"; then
  pass "the sign-in page asks a signed-in browser for the code (never shows it) and offers Approve / Deny"
else
  fail "the sign-in page asks a signed-in browser for the code (never shows it) and offers Approve / Deny"
fi
eq "a signed-in browser cannot approve without the code the app shows (400)" \
  "$(ctl raw POST /api/v1/auth/login/approve "$(jq -nc --arg l "$DENY_ID" '{login:$l,approve:true}')" \
    --cookie --header 'x-csrf-token:@csrf' | head -1)" "400"
eq "…and the pending login is still pending" \
  "$(ctl raw POST /api/v1/auth/login/poll "$(jq -c '{pollToken}' <<<"$STARTED")" | tail -n +2 | jq -r '.status')" "pending"
api POST /api/v1/auth/login/approve "$(jq -nc --arg l "$DENY_ID" '{login:$l,approve:false}')" >/dev/null
eq "Deny really denies (the client's poll answers denied, no session)" \
  "$(ctl raw POST /api/v1/auth/login/poll "$(jq -c '{pollToken}' <<<"$STARTED")" | tail -n +2 | jq -r '"\(.status) \(.session)"')" \
  "denied null"
if [ -n "${JAFARI_TEAM_ADMIN_DIR:-}" ]; then
  eq "with the web admin served, a bare /login goes to the console" "$(ctl page /login | head -1)" "303 /"
  check "the admin's /authorities and /my/devices are the admin's (not swallowed by /auth/*)" \
    sh -c "curl -fsS '$URL/authorities' | grep -qi '<!doctype html' && curl -fsS '$URL/my/devices' | grep -qi '<!doctype html'"
else
  echo "SKIP  web admin routes (apps/team-admin/dist is not built)"
fi

# ── 6. a member without a policy is refused ──
client_start bob
client_send login
client_read login 30 || die "bob: login start"
LOGIN=$ANSWER
ctl approve bob@e2e.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "bob: approving the login in the browser"
client_read signedIn 60 || die "bob: sign-in did not finish"
BOB=$ANSWER
eq "bob signs in (browser approval with password change + TOTP enrolment)" \
  "$(jq -r '"\(.ok) \(.status.state) \(.status.member.login)"' <<<"$BOB")" "true signedIn bob"
eq "bob has no policy: no certificate, the reason is no_access" \
  "$(jq -r '"\(.status.certificate) \(.status.lastError.code)"' <<<"$BOB")" "null team.no_access"
client_ask 30 servers
eq "bob's catalog is empty" "$(jq -r '.servers | length' <<<"$ANSWER")" "0"
client_ask 60 connect "$SERVER_ID" deploy id -un
eq "bob cannot open a session" "$(jq -r '"\(.ok) \(.code)"' <<<"$ANSWER")" "false team.server_not_found"
eq "audit: the refusal is on record (certificate.refused, no_policy)" \
  "$(audit "kind=certificate.refused&memberId=$BOB_ID" | jq -r '.items[0].details.reason')" "no_policy"

# ── 6a. access on request: bob asks from his Terminal, a second person
#        approves, and bob's Terminal follows on its own ──
api POST /api/v1/admin/policies "$(jq -nc --arg b "$BOB_ID" \
  '{name:"Testing on request",subjects:{memberIds:[$b],roles:[],idpGroups:[]},environments:["testing"],
    groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true,requiresApproval:true,maxRequestSecs:1800}')" >/dev/null
client_ask 60 renew
eq "a policy that needs approval grants nothing by itself" "$(jq -r '"\(.ok) \(.code)"' <<<"$ANSWER")" "false team.no_access"
client_ask 30 status
eq "bob's status: may ask for access, may not open the admin console" \
  "$(jq -r '.status.capabilities | "\(.requestAccess) \(.openAdmin) \(.approveAccess)"' <<<"$ANSWER")" "true false false"
client_ask 30 admin
eq "«Управление командой» for a member: the console's sign-in page, no pass" \
  "$(jq -r '"\(.ok) \(.signedIn) \(.reason)"' <<<"$ANSWER")" "true false team.forbidden"
# bob's own browser (its own cookie jar; the authenticator enrolled above).
bob() { TEAMCTL_STATE="$WORK/browser-bob.json" python3 "$HERE/teamctl.py" "$@"; }
cp "$TEAMCTL_STATE" "$WORK/browser-bob.json"
bob again bob@e2e.test "$MEMBER_PASSWORD" >/dev/null || die "bob: browser sign-in"
eq "bob sees what he may ask for" \
  "$(bob api GET /api/v1/access/requestable | jq -r 'map("\(.environments | join(",")) \(.maxDurationSecs)") | join(";")')" "testing 1800"
# From here on bob's Terminal does its own background work (access requests
# looked at every second instead of every 30 s); the script sends it nothing
# until the approval has been followed.
client_ask 10 background 1000
client_ask 30 request testing 600 e2e: look at web-e2e
REQUEST_ID="$(jq -r '.request.id' <<<"$ANSWER")"
eq "bob files an access request from Terminal: pending" "$(jq -r '"\(.ok) \(.request.status)"' <<<"$ANSWER")" "true pending"
eq "nobody approves their own request (403)" \
  "$(bob raw POST "/api/v1/access/requests/$REQUEST_ID/decide" '{"approve":true,"comment":""}' \
    --cookie --header 'x-csrf-token:@csrf' | head -1)" "403"
eq "the owner (a second person) approves it" \
  "$(api POST "/api/v1/access/requests/$REQUEST_ID/decide" '{"approve":true,"comment":"ok"}' | jq -r '.status')" "approved"
APPROVED_AT=$SECONDS
if client_watch 60 '.status.certificate.principals // [] | index("env-test")'; then
  pass "bob's Terminal follows the approval by itself ($((SECONDS - APPROVED_AT)) s, no command sent): certificate with the requested principal"
else
  fail "bob's Terminal did not follow the approval by itself within 60 s"
fi
GRANTED=$ANSWER
check "that certificate does not outlive the grant (10 minutes, not the policy's 15)" \
  jq -e '.status.certificate | (.validBefore - .validAfter) <= 660' <<<"$GRANTED"
eq "bob's status counts the active grant" "$(jq -r '"\(.status.access.activeGrants) \(.status.access.pendingMine)"' <<<"$GRANTED")" "1 0"
client_ask 30 catalog
eq "the granted server is already in bob's cached catalog (no refresh asked for)" \
  "$(jq -r '.servers | map("\(.name) \(.osUsers|join(","))") | join(";")' <<<"$ANSWER")" "web-e2e deploy"
client_ask 90 connect "$SERVER_ID" deploy id -un
if [ "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER")" = "true deploy" ]; then
  pass "access on request ends in a working SSH login as deploy"
else
  fail "access on request ends in a working SSH login ($(jq -c . <<<"$ANSWER"))"
fi
eq "audit: the request, its approval by the owner and the certificate that used it" \
  "$(audit "memberId=$BOB_ID" | jq -r --arg r "$REQUEST_ID" '[.items[] | select(.kind == "access.request.create"
      or .kind == "access.request.approved" or (.kind == "certificate.issue" and (.details.accessRequests // [] | index($r))))
    | .kind] | unique | join(",")')" \
  "access.request.approved,access.request.create,certificate.issue"
# An administrator ends the grant early: bob's Terminal notices on its own,
# and the certificate that carried the grant is not offered any more.
api POST "/api/v1/admin/access-requests/$REQUEST_ID/revoke" '{"comment":"e2e: done"}' >/dev/null ||
  fail "revoking the grant early"
if client_watch 60 '.status.certificate == null and .status.access.activeGrants == 0'; then
  pass "a grant ended early is followed by itself too: no grant, the certificate dropped (bob has no other access)"
else
  fail "bob's Terminal did not follow the end of the grant within 60 s"
fi
client_ask 30 catalog
eq "…and the server left bob's cached catalog" "$(jq -r '.servers | length' <<<"$ANSWER")" "0"
client_stop

# ── 7. a member with a policy: device, certificate, a real SSH session ──
client_start alice
client_send login
client_read login 30 || die "alice: login start"
LOGIN=$ANSWER
ctl approve alice@e2e.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "alice: approving the login in the browser"
pass "approval needs the code typed from the app (a wrong one is refused, the token works once); no browser session"
client_read signedIn 60 || die "alice: sign-in did not finish"
ALICE=$ANSWER
eq "alice signs in with the real client; the device is registered and active" \
  "$(jq -r '"\(.ok) \(.status.state) \(.status.device.status)"' <<<"$ALICE")" "true signedIn active"
DEVICE_ID="$(jq -r '.status.device.id' <<<"$ALICE")"
KEY_ID="$(jq -r '.status.certificate.keyId' <<<"$ALICE")"
SERIAL="$(jq -r '.status.certificate.serial' <<<"$ALICE")"
eq "alice has a certificate with the policy's principal" \
  "$(jq -r '.status.certificate.principals | join(",")' <<<"$ALICE")" "env-test"
check "the key id names member, space and device (alice@e2e/<device>/<serial>)" \
  sh -c "echo '$KEY_ID' | grep -Eq '^alice@e2e/[a-z0-9._-]+/$SERIAL\$'"
check "renew_after lies before the expiry" \
  jq -e '.status.certificate | .renewAfter > .validAfter and .renewAfter < .validBefore' <<<"$ALICE"
client_ask 30 servers
eq "alice's catalog: the target as deploy" \
  "$(jq -r '.servers | map("\(.name) \(.host):\(.port) \(.osUsers|join(","))") | join(";")' <<<"$ANSWER")" \
  "web-e2e 127.0.0.1:$SSH_PORT deploy"
# The target logs through rsyslog to a file that any local user could write,
# so the agent attributes a login only when it ties the log line to a live
# sshd process — and it reads the file once a second. This session therefore
# lasts a little longer than one command (a shorter one is recorded as
# "unverified": named, not attributed, and no proof for certificates-only).
client_ask 90 connect "$SERVER_ID" deploy id -un\; sleep 3
SESSION=$ANSWER
if [ "$(jq -r '"\(.ok) \(.output)"' <<<"$SESSION")" = "true deploy" ]; then
  pass "a real SSH session through the client's own engine: certificate login, host verified by the host CA, command ran as deploy"
else
  fail "a real SSH session through the client's own engine ($(jq -c . <<<"$SESSION"))"
  docker exec "$SSHD_NAME" tail -20 /var/log/auth.log || true
fi
client_ask 60 connect "$SERVER_ID" root id -un
eq "an OS user outside the catalog is refused before any connection" \
  "$(jq -r '.code' <<<"$ANSWER")" "team.os_user_not_allowed"
client_ask 30 flush

# ── 8. the audit log ──
eq "audit: certificate.issue with the key id, attributed to alice and her device" \
  "$(audit "kind=certificate.issue&memberId=$ALICE_ID" | jq -r --arg k "$KEY_ID" \
    '[.items[] | select(.details.keyId == $k)][0] | "\(.source) \(.memberLogin) \(.deviceId)"')" \
  "server alice $DEVICE_ID"
sshd_accepted() {
  audit "kind=sshd.accepted&serverId=$SERVER_ID" | jq -e --arg k "$KEY_ID" \
    '[.items[] | select(.details.keyId == $k)] | length == 1'
}
check "audit: sshd's own account of the login arrives from the agent (sshd.accepted, right key id, once)" \
  wait_for 20 sshd_accepted
eq "audit: that record is the agent's, attributed through the certificate" \
  "$(audit "kind=sshd.accepted&serverId=$SERVER_ID" | jq -r --arg k "$KEY_ID" \
    '[.items[] | select(.details.keyId == $k)][0] | "\(.source) \(.memberLogin) \(.deviceId) \(.details.osUser) \(.details.serial)"')" \
  "agent alice $DEVICE_ID deploy $SERIAL"
eq "audit: the Terminal's own report is marked as the client's word (session.open)" \
  "$(audit "kind=session.open&memberId=$ALICE_ID" | jq -r '.items[-1] | "\(.source) \(.serverName) \(.details.osUser)"')" \
  "client web-e2e deploy"
eq "audit: the hash chain verifies" \
  "$(api GET /api/v1/admin/audit/verify | jq -r '"\(.ok) \(.brokenAt)"')" "true null"

# ── 9. access that goes around the team is visible ──
docker exec "$SSHD_NAME" sh -c '
  ssh-keygen -q -t ed25519 -N "" -f /root/legacy_key &&
  install -d -o legacy -g legacy -m 700 /home/legacy/.ssh &&
  install -o legacy -g legacy -m 600 /root/legacy_key.pub /home/legacy/.ssh/authorized_keys'
check "a plain key in authorized_keys still logs in (the agent does not lock anybody out)" \
  docker exec "$SSHD_NAME" ssh -i /root/legacy_key -p "$SSH_PORT" -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null legacy@127.0.0.1 true
bypass_recorded() {
  audit "kind=sshd.accepted.bypass&serverId=$SERVER_ID" | jq -e \
    '.items | length == 1 and (.[0] | .source == "agent" and .memberId == null
      and .details.osUser == "legacy" and (.details.reason | startswith("no certificate: ")))'
}
check "audit: that login is recorded as sshd.accepted.bypass (no member, reason 'no certificate: …')" \
  wait_for 20 bypass_recorded

# ── 9a. certificates only: the agent closes the way around the team ──
SERVER_PUT="$(api GET "/api/v1/admin/servers/$SERVER_ID" | jq -c \
  '{name,host,port,environment,groupId,osUsers,notes,breakGlassUsers:(.breakGlassUsers // []),enforceCertificatesOnly:true}')"
eq "the owner switches the server to certificates only" \
  "$(api PUT "/api/v1/admin/servers/$SERVER_ID" "$SERVER_PUT" | jq -r '.enforceCertificatesOnly')" "true"
certificates_only() {
  docker exec "$SSHD_NAME" sshd -T | grep -qi '^authorizedkeysfile none$' &&
    docker exec "$SSHD_NAME" sshd -T | grep -qi '^passwordauthentication no$' &&
    { docker exec "$SSHD_NAME" jafari-team-agent status || true; } | grep -Eq '^Certificates only: +on$'
}
if wait_for $((POLL_SECS * 4 + 10)) certificates_only; then
  pass "the agent enforces certificates only (sshd -T: AuthorizedKeysFile none, no passwords; status 'on')"
else
  { docker exec "$SSHD_NAME" jafari-team-agent status || true; } | grep -i 'certificates only' || true
  fail "the agent did not switch the server to certificates only"
fi
check "the plain key in authorized_keys is refused now" \
  sh -c '! docker exec "$1" ssh -i /root/legacy_key -p "$2" -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null legacy@127.0.0.1 true' _ "$SSHD_NAME" "$SSH_PORT"
client_ask 90 connect "$SERVER_ID" deploy id -un
eq "a team certificate still logs in" "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER")" "true deploy"
enforcement_recorded() {
  audit "kind=agent.enforcement&serverId=$SERVER_ID" | jq -e \
    '[.items[] | select(.source == "agent" and .details.state == "on" and .details.wanted == true)] | length >= 1'
}
check "audit: the agent's word that certificates only is in effect (agent.enforcement, state on)" \
  wait_for 30 enforcement_recorded

# ── 10. revoking a certificate ends the SSH session it opened ──
accepted_logins() {
  audit "kind=sshd.accepted&serverId=$SERVER_ID" | jq --arg k "$KEY_ID" '[.items[] | select(.details.keyId == $k)] | length'
}
ACCEPTED_BEFORE="$(accepted_logins)"
client_ask 90 hold "$SERVER_ID" deploy id -un
HELD_ID="$(jq -r '.session' <<<"$ANSWER")"
eq "an SSH session as deploy is open and stays open" "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER")" "true deploy"
held_seen() { [ "$(accepted_logins)" -gt "$ACCEPTED_BEFORE" ]; }
check "the agent has seen that login (sshd.accepted)" wait_for 20 held_seen
CERT_KRL="$(api POST /api/v1/admin/revocations "$(jq -nc --arg s "$SERIAL" \
  '{kind:"certificate",target:$s,reason:"e2e: certificate copied"}')" | jq -r '.krlVersion')"
cert_krl_applied() {
  [ "$(api GET "/api/v1/admin/servers/$SERVER_ID" | jq -r '.agent.krlVersion')" = "$CERT_KRL" ]
}
check "revocation list v$CERT_KRL (one certificate) applied by the agent" wait_for $((POLL_SECS * 2 + 5)) cert_krl_applied
client_ask 60 held "$HELD_ID" $((POLL_SECS * 3 + 15))
check "the session that certificate opened is ended by the agent (the client sees it drop)" \
  jq -e '.state != "Connected"' <<<"$ANSWER"
sshd_terminated() {
  audit "kind=sshd.terminated&serverId=$SERVER_ID" | jq -e --arg d "$DEVICE_ID" --argjson s "$SERIAL" \
    '[.items[] | select(.source == "agent" and .deviceId == $d and .memberLogin == "alice"
      and .details.serial == $s)] | length >= 1'
}
check "audit: sshd.terminated from the agent, attributed to alice's device and that certificate" \
  wait_for 30 sshd_terminated
# The client tries to reconnect with the revoked certificate (sshd refuses
# it); closing the tab ends that.
client_ask 10 close "$HELD_ID"
client_ask 60 renew
eq "a new certificate replaces the revoked one" \
  "$(jq -r --argjson s "$SERIAL" '"\(.ok) \(.status.certificate.serial != $s)"' <<<"$ANSWER")" "true true"
client_ask 90 connect "$SERVER_ID" deploy id -un
eq "…and logs in again" "$(jq -r '"\(.ok) \(.output)"' <<<"$ANSWER")" "true deploy"

# ── 10b. revoking the device: within the agent's poll interval ──
# The client reports the session it has just closed a moment later, on its
# own. Let that report out first: arriving after the revocation it would be
# answered 401, the client would know it is signed out and would not dial
# the server at all — and what is checked below is sshd refusing the
# certificate (seen when the machine is busy).
client_ask 30 flush
REVOKED_TS="$(date +%s)"
REVOCATION="$(api POST /api/v1/admin/revocations "$(jq -nc --arg d "$DEVICE_ID" \
  '{kind:"device",target:$d,reason:"e2e: lost laptop"}')")"
REVOKED_AT=$SECONDS
KRL_VERSION="$(jq -r '.krlVersion' <<<"$REVOCATION")"
krl_applied() {
  [ "$(api GET "/api/v1/admin/servers/$SERVER_ID" | jq -r '.agent.krlVersion')" = "$KRL_VERSION" ]
}
if wait_for $((POLL_SECS * 2 + 5)) krl_applied; then
  pass "revocation list v$KRL_VERSION applied by the agent $((SECONDS - REVOKED_AT)) s after the revocation (poll interval $POLL_SECS s)"
else
  fail "the agent did not apply revocation list v$KRL_VERSION within $((POLL_SECS * 2 + 5)) s"
fi
client_ask 90 connect "$SERVER_ID" deploy id -un
eq "after the revocation the next login with the still-unexpired certificate fails" \
  "$(jq -r '.ok' <<<"$ANSWER")" "false"
# sshd (at its default LogLevel) names a revoked certificate by the
# fingerprint of its key; the Team Server maps that to the device.
sshd_rejected() {
  audit "kind=sshd.rejected&serverId=$SERVER_ID" | jq -e --arg d "$DEVICE_ID" --argjson t "$REVOKED_TS" \
    '[.items[] | select(.deviceId == $d and .memberLogin == "alice" and .details.reportedAt >= $t
      and (.details.reason | startswith("revoked: ")))] | length >= 1'
}
check "audit: sshd refused the revoked certificate (sshd.rejected, attributed to alice's device)" \
  wait_for 20 sshd_rejected
client_ask 60 refresh
eq "revoking the device ends the session bound to it: the client must sign in again" \
  "$(jq -r '.status.state' <<<"$ANSWER")" "needsSignIn"
client_send login
client_read login 30 || die "alice: second login start"
LOGIN=$ANSWER
ctl approve alice@e2e.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "alice: approving the second login in the browser"
client_read signedIn 60 || die "alice: the second sign-in did not finish"
client_ask 60 refresh
eq "after a new sign-in the client learns the device is disabled and offers no certificate" \
  "$(jq -r '"\(.status.device.status) \(.status.certificate) \(.status.lastError.code)"' <<<"$ANSWER")" "disabled null team.device_disabled"
client_ask 60 renew
eq "a disabled device gets no new certificate" "$(jq -r '"\(.ok) \(.code)"' <<<"$ANSWER")" "false team.device_disabled"
eq "audit: the chain still verifies at the end" \
  "$(api GET /api/v1/admin/audit/verify | jq -r '.ok')" "true"
client_stop

# ── 10c. «Управление командой»: a one-time pass from the owner's Terminal ──
OWNER_ID="$(api GET /api/v1/me | jq -r '.member.id')"
client_start owner
client_send login
client_read login 30 || die "owner: login start"
LOGIN=$ANSWER
ctl approve "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "owner: approving the Terminal login in the browser"
client_read signedIn 60 || die "owner: the Terminal sign-in did not finish"
eq "the owner signs in with the real client; it offers the admin console" \
  "$(jq -r '"\(.ok) \(.status.member.role) \(.status.capabilities.openAdmin) \(.status.capabilities.approveAccess)"' <<<"$ANSWER")" \
  "true owner true true"
OWNER_DEVICE="$(jq -r '.status.device.id' <<<"$ANSWER")"
client_ask 30 admin
HANDOFF_URL="$(jq -r '.url' <<<"$ANSWER")"
eq "the owner's Terminal gets a one-time pass" "$(jq -r '"\(.ok) \(.signedIn)"' <<<"$ANSWER")" "true true"
check "…for this Team Server's /auth/handoff" \
  sh -c 'case "$1" in "$2/auth/handoff?ticket=jth_"*) exit 0 ;; *) exit 1 ;; esac' _ "$HANDOFF_URL" "$URL"
FIRST="$(headers_of "$HANDOFF_URL")"
WEB_COOKIE="$(sed -nE 's/^[Ss]et-[Cc]ookie: (jts_session=[^;]+).*/\1/p' <<<"$FIRST" | head -1)"
eq "the pass redeemed once: 303 with a console session cookie" \
  "$(head -1 <<<"$FIRST" | cut -d' ' -f2) ${WEB_COOKIE:+cookie}" "303 cookie"
check "the redeem answer is not cacheable" grep -Eqi '^cache-control:.*no-store' <<<"$FIRST"
check "the redeem answer sends no Referer onwards" grep -Eqi '^referrer-policy: *no-referrer$' <<<"$FIRST"
eq "the console session works in the browser: it is the owner" \
  "$(curl -fsS -H "Cookie: $WEB_COOKIE" "$URL/api/v1/me" | jq -r '.member.role')" "owner"
WEB_CSRF="$(curl -fsS -H "Cookie: $WEB_COOKIE" "$URL/api/v1/auth/csrf" | jq -r '.csrfToken')"
eq "…but it cannot approve Terminal sign-ins (403)" \
  "$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Cookie: $WEB_COOKIE" -H "x-csrf-token: $WEB_CSRF" \
    -H 'Content-Type: application/json' -d '{"login":"x","approve":true,"userCode":"AAAA-BBBB"}' \
    "$URL/api/v1/auth/login/approve")" "403"
eq "…nor mint passes (403)" \
  "$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Cookie: $WEB_COOKIE" -H "x-csrf-token: $WEB_CSRF" \
    "$URL/api/v1/auth/handoff")" "403"
SECOND="$(headers_of "$HANDOFF_URL")"
eq "the same pass a second time: refused (303 to sign-in, no cookie)" \
  "$(head -1 <<<"$SECOND" | cut -d' ' -f2) $(grep -ci '^set-cookie: jts_session=' <<<"$SECOND" || true)" "303 0"
eq "audit: the pass, the console sign-in it opened (from the Terminal session, on its device), the refused second use" \
  "$(audit "kind=session.handoff&memberId=$OWNER_ID" | jq -r '.items | length > 0') \
$(audit "kind=member.login&memberId=$OWNER_ID" | jq -r --arg d "$OWNER_DEVICE" \
    '[.items[] | select(.details.method == "handoff" and .details.fromSessionId != null and .details.deviceId == $d)] | length') \
$(audit "kind=member.login.failed" | jq -r '[.items[] | select(.details.method == "handoff" and .details.reason == "unknown_or_used")] | length')" \
  "true 1 1"
eq "a browser (cookie) session gets no pass (403)" \
  "$(ctl raw POST /api/v1/auth/handoff --cookie --header 'x-csrf-token:@csrf' | head -1)" "403"
# A member's Terminal session asks the server directly (the client would not
# even ask): a CLI session of bob's, approved in bob's browser.
STARTED="$(ctl raw POST /api/v1/auth/login/start '{"client":"cli","clientVersion":"e2e"}' | tail -n +2)"
bob api POST /api/v1/auth/login/approve "$(jq -nc --arg l "$(jq -r '.verificationUrl' <<<"$STARTED" | sed 's/.*login=//')" \
  --arg c "$(jq -r '.userCode' <<<"$STARTED")" '{login:$l,approve:true,userCode:$c}')" >/dev/null ||
  fail "bob: approving a CLI login in his browser"
BOB_TOKEN="$(ctl raw POST /api/v1/auth/login/poll "$(jq -c '{pollToken}' <<<"$STARTED")" | tail -n +2 | jq -r '.session.token')"
eq "a member's Terminal session gets no pass from the server (403)" \
  "$(ctl raw POST /api/v1/auth/handoff --header "Authorization:Bearer $BOB_TOKEN" | head -1)" "403"
# The owner switches the pass off: the button then opens the sign-in page.
SECURITY_PUT="$(api GET /api/v1/admin/settings/security | jq -c '.adminHandoff = false')"
eq "the owner switches the pass off" \
  "$(api PUT /api/v1/admin/settings/security "$SECURITY_PUT" | jq -r '.adminHandoff')" "false"
client_ask 30 admin
eq "…then «Управление командой» opens the console's sign-in page" \
  "$(jq -r --arg u "$URL" '"\(.ok) \(.signedIn) \(.reason) \(.url == $u + "/")"' <<<"$ANSWER")" "true false team.handoff_disabled true"
client_stop

# ── 11. nothing secret in the logs ──
eq "healthz and readyz answer without authentication" \
  "$(curl -fsS "$URL/healthz") $(curl -fsS "$URL/readyz" | jq -r '.status')" "ok ok"
check "the server log has no token, password or TOTP secret" \
  sh -c "! grep -Eq 'jt[seapnch]_[A-Za-z0-9_-]{16,}|jtscim_[A-Za-z0-9_-]{16,}|$OWNER_PASSWORD|$MEMBER_PASSWORD|$OWNER_INITIAL|$MEMBER_INITIAL' '$WORK/server.log'"
