#!/usr/bin/env bash
# End-to-end run of the Teams SSH gateway (phase 3) with the real programs:
#
#   PostgreSQL (container) -> jafari-team-server migrate / init / serve
#   -> the owner (browser: cookie + CSRF) adds a server reached only through
#      the gateway, with recording, a policy, a member and a gateway
#   -> an OpenSSH target (container) prepared by hand, WITHOUT the agent:
#      TrustedUserCAKeys, AuthorizedPrincipalsFile with the gateway
#      principal, a host certificate signed through the admin API
#   -> jafari-team-gateway enroll + run (host process)
#   -> the member gets a team certificate like a Terminal does and uses
#      plain OpenSSH `ssh` through the gateway, pasting a one-time connection
#      ticket from the Team Server at the gateway's prompt (TD-042): exec, a
#      shell with a PTY, the recording, refused forwarding, the direct login
#      that must fail, revocation ending a live session;
#   -> a compromised gateway (its own token, a certificate it has seen) asks
#      the Team Server for sessions without the member: no ticket, a replayed
#      ticket, a ticket for another connection — all refused and audited;
#   -> the Terminal's client core connects through the gateway and answers
#      the ticket prompt by itself.
#
# Debug builds only. Two containers (jafari-terminal-teams-gw-pg and
# jafari-terminal-teams-gw-sshd), both on 127.0.0.1 only, both removed on
# exit with every file and process this script creates.
#
#   tests/teams-e2e/gateway.sh
#
# Environment: CARGO_TARGET_DIR (default <repo>/target), ports
# JAFARI_GW_E2E_PG_PORT (55442), _SERVER_PORT (18653), _SSH_PORT (22632),
# _GATEWAY_PORT (22642). JAFARI_GW_E2E_KEEP_LOGS=<dir> keeps the logs.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TARGET="${CARGO_TARGET_DIR:-$ROOT/target}"
PG_PORT="${JAFARI_GW_E2E_PG_PORT:-55442}"
SERVER_PORT="${JAFARI_GW_E2E_SERVER_PORT:-18653}"
SSH_PORT="${JAFARI_GW_E2E_SSH_PORT:-22632}"
GW_PORT="${JAFARI_GW_E2E_GATEWAY_PORT:-22642}"
PG_NAME=jafari-terminal-teams-gw-pg
SSHD_NAME=jafari-terminal-teams-gw-sshd
SSHD_IMAGE=jafari-terminal-teams-e2e-sshd:latest
URL="http://127.0.0.1:$SERVER_PORT"
WORK="$(mktemp -d -t jafari-terminal-teams-gw-e2e.XXXXXX)"
SERVER_PID=""
GATEWAY_PID=""
LIVE_PID=""
PASSED=0
FAILED=0

cleanup() {
  local code=$?
  set +e
  for pid in "${CLIENT_PID:-}" "$LIVE_PID" "$GATEWAY_PID" "$SERVER_PID"; do
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; fi
  done
  if [ -n "${JAFARI_GW_E2E_KEEP_LOGS:-}" ]; then
    mkdir -p "$JAFARI_GW_E2E_KEEP_LOGS"
    docker exec "$SSHD_NAME" cat /var/log/auth.log >"$WORK/sshd-auth.log" 2>/dev/null
    cp "$WORK"/*.log "$JAFARI_GW_E2E_KEEP_LOGS"/ 2>/dev/null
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
audit() { api GET "/api/v1/admin/audit?limit=200&$1"; }

# The Terminal's own client core (crates/jafari-core/examples/team_e2e.rs),
# driven line by line as in run.sh.
client_start() { # <name>
  mkdir -p "$WORK/client-$1"
  coproc CLIENT { exec "$TARGET/debug/examples/team_e2e" "$WORK/client-$1" "$URL" 2>>"$WORK/client-$1.log"; }
  client_read ready 20 || die "the Terminal client ($1) did not start"
}
client_send() { echo "$*" >&"${CLIENT[1]}"; }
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

echo "# toolchain: $(rustc --version) | $(docker --version) | $(ssh -V 2>&1)"
echo "# building debug binaries (server, gateway, the Terminal client core)…"
(cd "$ROOT" && cargo build --quiet -p jafari-team-server -p jafari-team-gateway &&
  cargo build --quiet -p jafari-core --example team_e2e)
SERVER_BIN="$TARGET/debug/jafari-team-server"
GATEWAY_BIN="$TARGET/debug/jafari-team-gateway"
docker image inspect "$SSHD_IMAGE" >/dev/null 2>&1 || docker build -q -t "$SSHD_IMAGE" "$HERE/docker" >/dev/null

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
OWNER_EMAIL=owner@gw-e2e.test
OWNER_INITIAL="initial-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Aa1"
OWNER_PASSWORD="owner-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Bb2"
MEMBER_INITIAL="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Cc3"
MEMBER_PASSWORD="member-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')-Dd4"
wait_for 30 "$SERVER_BIN" migrate || die "jafari-team-server migrate"
pass "jafari-team-server migrate (with 0005_gateway)"
JAFARI_TEAM_INIT_OWNER_PASSWORD="$OWNER_INITIAL" "$SERVER_BIN" init \
  --space gwe2e --name "Gateway E2E" --owner-email "$OWNER_EMAIL" --owner-login owner \
  >"$WORK/init.log" 2>&1 || { cat "$WORK/init.log"; die "jafari-team-server init"; }
"$SERVER_BIN" serve >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
wait_for 30 curl -fsS -o /dev/null "$URL/api/v1/meta" || { tail -20 "$WORK/server.log"; die "jafari-team-server serve"; }
ctl signin "$OWNER_EMAIL" "$OWNER_INITIAL" "$OWNER_PASSWORD" >/dev/null || die "owner sign-in"
pass "Team Server up, owner signed in (cookie + CSRF)"

# ── 2. catalog: a gateway-only, recorded server; a policy; a member; a gateway ──
SERVER_ID="$(api POST /api/v1/admin/servers "$(jq -nc --argjson p "$SSH_PORT" \
  '{name:"web-gw",host:"127.0.0.1",port:$p,environment:"testing",groupId:null,
    osUsers:[{user:"deploy",principals:["env-test"]}],notes:"gateway e2e target"}')" | jq -r '.id')"
GW_SETTINGS="$(api PUT "/api/v1/admin/servers/$SERVER_ID/gateway" \
  '{"access":"gateway","recordSessions":true,"allowSftp":false}')"
GW_PRINCIPAL="$(jq -r '.principals[] | select(.user=="deploy") | .principals[0]' <<<"$GW_SETTINGS")"
eq "server web-gw: gateway only, recorded; deploy has just the gateway principal" \
  "$(jq -r '"\(.settings.access) \(.settings.recordSessions) \(.principals[0].principals | length) \(.usernames[0])"' <<<"$GW_SETTINGS")" \
  "gateway true 1 deploy%web-gw"
case "$GW_PRINCIPAL" in gw-*) pass "the gateway principal is reserved (gw-…): $GW_PRINCIPAL" ;; *) die "no gateway principal" ;; esac
ALICE_ID="$(api POST /api/v1/admin/members "$(jq -nc --arg p "$MEMBER_INITIAL" \
  '{login:"alice",email:"alice@gw-e2e.test",displayName:"alice",role:"member",initialPassword:$p}')" | jq -r '.id')"
api POST /api/v1/admin/policies "$(jq -nc --arg a "$ALICE_ID" \
  '{name:"Testers",subjects:{memberIds:[$a],roles:[],idpGroups:[]},environments:["testing"],
    groupIds:[],ttlSecs:900,permitPortForwarding:true,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" >/dev/null || die "policy"
GATEWAY_ID="$(api POST /api/v1/admin/gateways "$(jq -nc --arg a "127.0.0.1:$GW_PORT" \
  '{name:"gw-e2e",address:$a,egressAddresses:["127.0.0.1/32"]}')" | jq -r '.id')"
[ -n "$GATEWAY_ID" ] && [ "$GATEWAY_ID" != null ] || die "creating the gateway"
pass "admin API: member alice, policy (testing, port forwarding allowed by policy), gateway gw-e2e"

# ── 3. the agentless target ──
docker run -d --name "$SSHD_NAME" --network host -e SSH_PORT="$SSH_PORT" "$SSHD_IMAGE" >/dev/null
wait_for 30 docker exec "$SSHD_NAME" test -f /run/sshd.pid || die "sshd in the target container"
HOST_KEY="$(docker exec "$SSHD_NAME" cat /etc/ssh/ssh_host_ed25519_key.pub)"
HOST_CERT="$(api POST "/api/v1/admin/servers/$SERVER_ID/host-certificate" \
  "$(jq -nc --arg k "$HOST_KEY" '{hostPublicKey:$k}')" | jq -r '.certificate')"
USER_CA="$(api GET /api/v1/admin/cas | jq -r '[.[] | select(.kind=="user" and .active)][0].publicKey')"
HOST_CA="$(api GET /api/v1/admin/cas | jq -r '[.[] | select(.kind=="host" and .active)][0].publicKey')"
docker exec -i "$SSHD_NAME" sh -c 'cat >/etc/ssh/ssh_host_ed25519_key-cert.pub' <<<"$HOST_CERT"
docker exec -i "$SSHD_NAME" sh -c 'mkdir -p /etc/ssh/jafari-team/principals && cat >/etc/ssh/jafari-team/user_ca.pub' <<<"$USER_CA"
docker exec -i "$SSHD_NAME" sh -c 'cat >/etc/ssh/jafari-team/principals/deploy' <<<"$GW_PRINCIPAL"
docker exec "$SSHD_NAME" sh -c 'cat >/etc/ssh/sshd_config.d/20-team.conf <<CONF
HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub
TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub
AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u
CONF
sshd -t && kill -HUP "$(cat /run/sshd.pid)"' || die "preparing the agentless target"
sleep 1
pass "agentless target: host certificate from the admin API, user CA, principals file with $GW_PRINCIPAL"

# ── 4. the gateway: enrol (token on standard input), run ──
cat >"$WORK/gateway.toml" <<TOML
listen = "127.0.0.1:$GW_PORT"
state_dir = "$WORK/gateway-state"
insecure_http = true
TOML
ENROLL="$(api POST "/api/v1/admin/gateways/$GATEWAY_ID/enroll" '{}')"
INSTALL="$(jq -r '.installCommand' <<<"$ENROLL")"
case "$INSTALL" in
  "sudo jafari-team-gateway enroll --server $URL --token-file /dev/stdin <<'JAFARI_TEAM_GATEWAY_TOKEN'"*)
    pass "enrolment: the install command feeds the token on standard input" ;;
  *) fail "enrolment: unexpected install command: $INSTALL" ;;
esac
jq -r '.token' <<<"$ENROLL" | "$GATEWAY_BIN" --config "$WORK/gateway.toml" enroll --server "$URL" --token-file - \
  >"$WORK/enroll.log" 2>&1 || { cat "$WORK/enroll.log"; die "jafari-team-gateway enroll"; }
pass "jafari-team-gateway enroll"
reenroll() {
  jq -r '.token' <<<"$ENROLL" |
    "$GATEWAY_BIN" --config "$WORK/gateway.toml" enroll --server "$URL" --token-file - --force
}
if reenroll >"$WORK/reenroll.log" 2>&1; then
  fail "an enrolment token works once (a second enrolment with it succeeded)"
elif grep -q 'answered 401' "$WORK/reenroll.log"; then
  pass "an enrolment token works once (the second use: 401)"
else
  fail "an enrolment token works once (unexpected: $(head -c 200 "$WORK/reenroll.log"))"
fi
eq "state files are private (0600)" "$(stat -c %a "$WORK/gateway-state/token" "$WORK/gateway-state/host_key" | sort -u)" "600"
JAFARI_GATEWAY_LOG=info,russh=warn "$GATEWAY_BIN" --config "$WORK/gateway.toml" run >"$WORK/gateway.log" 2>&1 &
GATEWAY_PID=$!
wait_for 20 bash -c "exec 3<>/dev/tcp/127.0.0.1/$GW_PORT" || { cat "$WORK/gateway.log"; die "the gateway does not listen"; }
eq "admin sees the gateway: enrolled, host certificate" \
  "$(api GET "/api/v1/admin/gateways/$GATEWAY_ID" | jq -r '"\(.enrolled) \(.hostCertificate)"')" "true true"

# ── 5. alice gets a team certificate (like a Terminal) ──
CERT_JSON="$(TEAMCTL_STATE="$WORK/browser-alice.json" python3 "$HERE/gwmember.py" cert \
  alice@gw-e2e.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" "$WORK/alice")" || die "alice: certificate"
SERIAL="$(jq -r '.serial' <<<"$CERT_JSON")"
eq "alice's direct certificate has no gateway principal" \
  "$(jq -r '[.principals[] | select(startswith("gw-"))] | length' <<<"$CERT_JSON")" "0"
printf '@cert-authority [127.0.0.1]:%s %s\n@cert-authority [127.0.0.1]:%s %s\n' \
  "$GW_PORT" "$HOST_CA" "$SSH_PORT" "$HOST_CA" >"$WORK/known_hosts"
# OpenSSH takes the first value of an option: BatchMode is set per use.
BASE_OPTS=(-F /dev/null -i "$WORK/alice/id_ed25519" -o CertificateFile="$WORK/alice/id_ed25519-cert.pub"
  -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile="$WORK/known_hosts" -o ConnectTimeout=10 -o LogLevel=ERROR)
SSH_OPTS=("${BASE_OPTS[@]}" -o BatchMode=yes)
# TD-042: through the gateway a plain `ssh` needs a one-time connection
# ticket, asked from the Team Server with the session of the device whose
# certificate it uses, and pasted at the gateway's prompt — SSH_ASKPASS
# plays the person pasting it (from $WORK/ticket).
cat >"$WORK/askpass" <<'SH'
#!/bin/sh
cat "$JAFARI_E2E_TICKET"
SH
chmod 700 "$WORK/askpass"
TICKET_OPTS=(-o BatchMode=no -o PreferredAuthentications=publickey,keyboard-interactive
  -o KbdInteractiveAuthentication=yes -o NumberOfPasswordPrompts=1)
new_ticket() { # [os user] -> $WORK/ticket
  python3 "$HERE/gwmember.py" ticket "$WORK/alice" web-gw "${1:-deploy}" | jq -r '.ticket' >"$WORK/ticket"
}
pasted_ssh() { # ssh with whatever $WORK/ticket holds pasted at the prompt
  JAFARI_E2E_TICKET="$WORK/ticket" SSH_ASKPASS="$WORK/askpass" SSH_ASKPASS_REQUIRE=force \
    ssh "${BASE_OPTS[@]}" "${TICKET_OPTS[@]}" "$@"
}
ticket_ssh() { new_ticket && pasted_ssh "$@"; }
gw_ssh() { ticket_ssh -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 "$@"; }
refused_reason() { audit "kind=gateway.session.refused" | jq -r '.items[0].details.reason'; }

# ── 6. through the gateway ──
EXEC_OUT="$(gw_ssh 'echo exec-$((40+2)); id -un' 2>"$WORK/exec.err" || true)"
eq "exec through the gateway (host certificate of the gateway checked by OpenSSH)" \
  "$(tr '\n' ' ' <<<"$EXEC_OUT")" "exec-42 deploy "
SHELL_OUT="$(printf 'echo shell-$((1000+234))\nexit\n' | gw_ssh -tt 2>"$WORK/shell.err" || true)"
if grep -q 'shell-1234' <<<"$SHELL_OUT"; then
  pass "an interactive shell with a PTY through the gateway"
else
  fail "an interactive shell with a PTY through the gateway: $(head -c 300 <<<"$SHELL_OUT") $(cat "$WORK/shell.err")"
fi
eq "the other spelling works too: deploy@web-gw@gateway" \
  "$(ticket_ssh -p "$GW_PORT" 'deploy@web-gw@127.0.0.1' 'id -un' 2>/dev/null || true)" "deploy"
check "audit: each of those connections got its ticket (gateway.ticket.issued)" \
  sh -c "test \"\$(python3 '$HERE/teamctl.py' api GET '/api/v1/admin/audit?limit=200&kind=gateway.ticket.issued' | jq -r '.items | length')\" -ge 3"
STARTED_TICKET="$(audit "kind=gateway.session.started" | jq -r '.items[0].details.ticketId')"
ISSUED_TICKETS="$(audit "kind=gateway.ticket.issued" | jq -r '[.items[].details.ticketId] | join(" ")')"
case " $ISSUED_TICKETS " in
  *" $STARTED_TICKET "*) pass "audit: the session names the ticket it was opened with (ticketId)" ;;
  *) fail "audit: the session names the ticket it was opened with (got '$STARTED_TICKET')" ;;
esac
check "the ticket itself is nowhere in the audit log" \
  sh -c "! python3 '$HERE/teamctl.py' api GET '/api/v1/admin/audit?limit=200' | grep -qF '$(cat "$WORK/ticket")'"
check "…nor in the logs of the Team Server and the gateway" \
  sh -c "! grep -qF '$(cat "$WORK/ticket")' '$WORK/server.log' '$WORK/gateway.log'"

# ── 6a. TD-042: the certificate alone is not enough ──
if ssh "${SSH_OPTS[@]}" -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 true >/dev/null 2>"$WORK/noticket.err"; then
  fail "plain ssh with the certificate but no ticket does not get through"
else
  pass "plain ssh with the certificate but no ticket does not get through"
fi
: >"$WORK/ticket"
if pasted_ssh -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 true >/dev/null 2>&1; then
  fail "an empty answer at the ticket prompt is refused"
else
  pass "an empty answer at the ticket prompt is refused"
fi
eq "audit: ticket_missing" "$(refused_reason)" "ticket_missing"
new_ticket
cp "$WORK/ticket" "$WORK/ticket.used"
eq "plain ssh with a pasted ticket works once…" \
  "$(pasted_ssh -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 'echo once' 2>/dev/null || true)" "once"
if pasted_ssh -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 true >/dev/null 2>&1; then
  fail "…and the same ticket a second time is refused"
else
  pass "…and the same ticket a second time is refused"
fi
eq "audit: ticket_unknown (used up)" "$(refused_reason)" "ticket_unknown"

# ── 6b. a compromised gateway: its own token, alice's (public) certificate ──
GW_TOKEN="$(cat "$WORK/gateway-state/token")"
ssh-keygen -q -t ed25519 -N '' -C evil-session -f "$WORK/evil-session"
gateway_api() { # <ticket or empty> <os user> -> HTTP status
  jq -nc --arg c "$(cat "$WORK/alice/id_ed25519-cert.pub")" --arg k "$(cat "$WORK/evil-session.pub")" \
    --arg t "$1" --arg u "$2" \
    '{certificate:$c, osUser:$u, target:"web-gw", clientAddress:"127.0.0.1", sessionPublicKey:$k}
     + (if $t == "" then {} else {ticket:$t} end)' |
    curl -sS -o "$WORK/evil.json" -w '%{http_code}' -H "Authorization: Bearer $GW_TOKEN" \
      -H 'Content-Type: application/json' --data-binary @- "$URL/api/v1/gateway/sessions"
}
SESSIONS_BEFORE="$(api GET "/api/v1/admin/gateway-sessions?memberId=$ALICE_ID&limit=200" | jq -r '.items | length')"
eq "compromised gateway: a session for alice without her ticket is refused (403)" "$(gateway_api "" deploy)" "403"
eq "…audited as ticket_missing, with alice and the gateway named" \
  "$(audit "kind=gateway.session.refused" | jq -r --arg g "$GATEWAY_ID" '.items[0] | "\(.details.reason) \(.memberLogin) \(.details.gatewayId == $g)"')" \
  "ticket_missing alice true"
eq "compromised gateway: replaying a ticket it relayed before is refused (403)" \
  "$(gateway_api "$(cat "$WORK/ticket.used")" deploy)" "403"
eq "…audited as ticket_unknown" "$(refused_reason)" "ticket_unknown"
new_ticket
cp "$WORK/ticket" "$WORK/ticket.misused"
eq "compromised gateway: alice's fresh ticket for deploy, used for another OS user, is refused (403)" \
  "$(gateway_api "$(cat "$WORK/ticket.misused")" root)" "403"
eq "…audited as ticket_mismatch (osUser)" \
  "$(audit "kind=gateway.session.refused" | jq -r '.items[0] | "\(.details.reason) \(.details.ticketMismatch)"')" \
  "ticket_mismatch osUser"
if pasted_ssh -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 true >/dev/null 2>&1; then
  fail "…and that misused ticket is burnt: alice's own connection with it is refused too"
else
  pass "…and that misused ticket is burnt: alice's own connection with it is refused too"
fi
eq "compromised gateway: not one session was opened by these attempts" \
  "$(api GET "/api/v1/admin/gateway-sessions?memberId=$ALICE_ID&limit=200" | jq -r '.items | length')" "$SESSIONS_BEFORE"

# ── 7. refused: forwarding through the gateway, the direct way around it ──
if ticket_ssh -p "$GW_PORT" -l 'deploy%web-gw' -W 127.0.0.1:"$SSH_PORT" 127.0.0.1 \
  </dev/null >/dev/null 2>"$WORK/forward.err"; then
  fail "port forwarding (direct-tcpip, ssh -W) through the gateway is refused"
else
  pass "port forwarding (direct-tcpip, ssh -W) through the gateway is refused"
fi
if gw_ssh -o ExitOnForwardFailure=yes -R 127.0.0.1:0:127.0.0.1:9 true >/dev/null 2>"$WORK/rforward.err"; then
  fail "remote forwarding (tcpip-forward, ssh -R) through the gateway is refused"
else
  pass "remote forwarding (tcpip-forward, ssh -R) through the gateway is refused"
fi
denied_kinds() {
  audit "kind=gateway.session.denied_request" | jq -r '[.items[].details.request] | unique | join(",")'
}
denied_has() { denied_kinds | grep -q "$1"; }
check "audit: direct-tcpip refusal on record (gateway.session.denied_request)" wait_for 10 denied_has direct-tcpip
check "audit: tcpip-forward refusal on record" wait_for 10 denied_has tcpip-forward
if ssh "${SSH_OPTS[@]}" -p "$SSH_PORT" deploy@127.0.0.1 true >/dev/null 2>"$WORK/direct.err"; then
  fail "a direct login to the gateway-only server with alice's own certificate is refused"
else
  pass "a direct login to the gateway-only server with alice's own certificate is refused"
fi
check "…and the target logged why (no authorized principal in the certificate)" \
  sh -c "docker exec '$SSHD_NAME' grep -Eqi 'authorized principal|listed principal' /var/log/auth.log"

# ── 8. the recording ──
SESSIONS="$(api GET "/api/v1/admin/recordings?memberId=$ALICE_ID&limit=50")"
eq "sessions on record: recorded, ended, by alice" \
  "$(jq -r '[.items[] | select(.status=="ended" and .recorded and .memberLogin=="alice")] | length >= 3' <<<"$SESSIONS")" "true"
FOUND=""
for id in $(jq -r '.items[].id' <<<"$SESSIONS"); do
  curl -fsS -b "jts_session=$(jq -r .cookie "$TEAMCTL_STATE")" \
    "$URL/api/v1/admin/recordings/$id/cast" -o "$WORK/cast-$id" || continue
  if grep -q 'shell-1234' "$WORK/cast-$id"; then FOUND=$id; fi
done
if [ -n "$FOUND" ]; then
  pass "the shell's recording downloads as asciicast and holds the output"
  eq "the cast starts with an asciicast v2 header" "$(head -1 "$WORK/cast-$FOUND" | jq -r '.version')" "2"
  ENDED="$(audit "kind=gateway.session.ended" | jq -c --arg s "$FOUND" '[.items[] | select(.details.sessionId==$s)][0]')"
  eq "SHA-256 of the download = recordingSha256 in the hash-chained audit record" \
    "$(sha256sum "$WORK/cast-$FOUND" | cut -d' ' -f1)" "$(jq -r '.details.recordingSha256' <<<"$ENDED")"
  eq "the gateway's own account agrees with the server's" "$(jq -r '.details.gatewayAgrees' <<<"$ENDED")" "true"
  check "the download itself is audited (recording.download)" \
    sh -c "test \"\$(python3 '$HERE/teamctl.py' api GET '/api/v1/admin/audit?limit=50&kind=recording.download' | jq -r '.items | length')\" -ge 1"
else
  fail "the shell's recording downloads as asciicast and holds the output"
fi
check "audit chain verifies" sh -c "python3 '$HERE/teamctl.py' api GET /api/v1/admin/audit/verify | jq -e '.ok == true'"

# ── 8a. the Terminal client core through the gateway (phase 3, wave 3) ──
# alice signs in with a real client (a second device of hers); the catalog
# says the server is gateway-only and recorded, and the session goes through
# the route — with not one connection of hers to the server itself.
client_start alice
client_send login
client_read login 30 || die "alice's Terminal: login start"
LOGIN=$ANSWER
TEAMCTL_STATE="$WORK/browser-alice.json" ctl approve alice@gw-e2e.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" \
  "$(jq -r '.verificationUrl' <<<"$LOGIN")" "$(jq -r '.userCode' <<<"$LOGIN")" >/dev/null ||
  die "alice's Terminal: approving the login in her browser"
client_read signedIn 60 || die "alice's Terminal: the sign-in did not finish"
eq "Terminal: alice signs in with the real client" \
  "$(jq -r '"\(.ok) \(.status.state) \(.status.member.login)"' <<<"$ANSWER")" "true signedIn alice"
client_ask 30 servers
eq "Terminal: the catalog marks the server gateway-only and recorded" \
  "$(jq -r --arg s "$SERVER_ID" '.servers[] | select(.id == $s) | "\(.name) \(.access) \(.recorded)"' <<<"$ANSWER")" \
  "web-gw gateway true"
eq "Terminal: the route names the gateway, the SSH username and no file transfer" \
  "$(jq -r --arg s "$SERVER_ID" '.routes[] | select(.serverId == $s) | "\(.usernames[0]) \(.gateways[0].name) \(.gateways[0].address) \(.allowSftp)"' <<<"$ANSWER")" \
  "deploy%web-gw gw-e2e 127.0.0.1:$GW_PORT false"
sshd_log() { docker exec "$SSHD_NAME" cat /var/log/auth.log; }
ACCEPTED_BEFORE="$(sshd_log | grep -c 'Accepted publickey for deploy' || true)"
# What a direct attempt with alice's own certificate leaves in sshd's log
# (step 7 made one on purpose, hence the difference and not the count).
DIRECT_SIGNS='not a listed principal|Connection closed by authenticating user|Failed publickey|Invalid user'
REFUSED_BEFORE="$(sshd_log | grep -Ec "$DIRECT_SIGNS" || true)"
RECORDED_BEFORE="$(api GET "/api/v1/admin/recordings?memberId=$ALICE_ID&limit=200" | jq -r '.items | length')"
client_ask 60 connect "$SERVER_ID" deploy 'echo core-$((40+2)); id -un'
eq "Terminal: a session on the gateway-only server through the route (PTY shell, the gateway's host certificate checked against the host CA)" \
  "$(jq -r '"\(.ok) \(.output | gsub("\n"; " "))"' <<<"$ANSWER")" "true core-42 deploy"
[ "$(jq -r '.ok' <<<"$ANSWER")" = true ] || echo "# the client said: $ANSWER"
eq "Terminal: the session says it goes through the gateway and is recorded" \
  "$(jq -r '"\(.gateway) \(.recorded)"' <<<"$ANSWER")" "gw-e2e true"
eq "Terminal: it took a connection ticket by itself and answered the gateway's prompt with it" \
  "$(audit "kind=gateway.session.started" | jq -r '.items[0].details.ticketId')" \
  "$(audit "kind=gateway.ticket.issued" | jq -r '.items[0].details.ticketId')"
sleep 2
eq "the target saw exactly one new login — the gateway's" \
  "$(($(sshd_log | grep -c 'Accepted publickey for deploy' || true) - ACCEPTED_BEFORE))" "1"
eq "no direct attempt by the client: the target's sshd refused nothing new" \
  "$(($(sshd_log | grep -Ec "$DIRECT_SIGNS" || true) - REFUSED_BEFORE))" "0"
recorded_more() {
  [ "$(api GET "/api/v1/admin/recordings?memberId=$ALICE_ID&limit=200" | jq -r '.items | length')" -gt "$RECORDED_BEFORE" ]
}
check "Terminal: that session is on record" wait_for 20 recorded_more
CORE_CAST=""
for id in $(api GET "/api/v1/admin/recordings?memberId=$ALICE_ID&limit=200" | jq -r '.items[] | select(.status == "ended") | .id'); do
  [ -s "$WORK/cast-$id" ] || curl -fsS -b "jts_session=$(jq -r .cookie "$TEAMCTL_STATE")" \
    "$URL/api/v1/admin/recordings/$id/cast" -o "$WORK/cast-$id" || continue
  if grep -q 'core-42' "$WORK/cast-$id"; then CORE_CAST=$id; fi
done
if [ -n "$CORE_CAST" ]; then
  pass "Terminal: its recording holds what the session printed"
else
  fail "Terminal: its recording holds what the session printed"
fi
client_stop
CLIENT_PID=""
# Logins the gateway refuses before asking the Team Server are audited
# (batched in its heartbeat): a plain key, not a certificate.
ssh-keygen -q -t ed25519 -N '' -C stranger -f "$WORK/stranger"
ssh -F /dev/null -i "$WORK/stranger" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$WORK/known_hosts" -o ConnectTimeout=10 -o LogLevel=ERROR \
  -p "$GW_PORT" -l 'deploy%web-gw' 127.0.0.1 true >/dev/null 2>&1 &&
  fail "a plain key gets nothing from the gateway" || pass "a plain key gets nothing from the gateway"
refused_prelogin() {
  audit "kind=gateway.login.refused" | jq -e '[.items[] | select(.details.username == "deploy%web-gw")] | length >= 1'
}
check "audit: the gateway's own refusal reaches the log (gateway.login.refused, with the username)" \
  wait_for 45 refused_prelogin

# ── 9. revocation ends a live session ──
gw_ssh 'echo live; exec sleep 300' >"$WORK/live.out" 2>"$WORK/live.err" &
LIVE_PID=$!
live_count() {
  [ "$(api GET "/api/v1/admin/gateway-sessions?memberId=$ALICE_ID&status=live" | jq -r '.items | length')" -ge 1 ]
}
wait_for 20 live_count || die "the live session does not show up"
LIVE_ID="$(api GET "/api/v1/admin/gateway-sessions?memberId=$ALICE_ID&status=live" | jq -r '.items[0].id')"
api POST /api/v1/admin/revocations "$(jq -nc --arg s "$SERIAL" '{kind:"certificate",target:$s,reason:"gateway e2e"}')" >/dev/null ||
  die "revoking alice's certificate"
gone() { ! kill -0 "$LIVE_PID" 2>/dev/null; }
if wait_for 30 gone; then
  pass "revoking the certificate ends the live session through the gateway"
  LIVE_PID=""
else
  fail "revoking the certificate ends the live session through the gateway"
fi
eq "the session is terminated, reason revoked" \
  "$(api GET "/api/v1/admin/gateway-sessions/$LIVE_ID" | jq -r '"\(.status) \(.endReason)"')" "terminated revoked"
check "audit: gateway.session.terminated" \
  sh -c "python3 '$HERE/teamctl.py' api GET '/api/v1/admin/audit?limit=50&kind=gateway.session.terminated' | jq -e '.items | length >= 1'"
if gw_ssh true >/dev/null 2>&1; then
  fail "a revoked certificate cannot open a new session"
else
  pass "a revoked certificate cannot open a new session"
fi
eq "audit: the refusal says revoked" \
  "$(audit "kind=gateway.session.refused" | jq -r '.items[0].details.reason')" "revoked"

# ── 10. the gateway shuts down cleanly ──
kill "$GATEWAY_PID"
if wait "$GATEWAY_PID"; then pass "the gateway stops on SIGTERM"; else fail "the gateway stops on SIGTERM"; fi
GATEWAY_PID=""
