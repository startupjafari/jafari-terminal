# Content of the manual test stand. Sourced by ../stand.sh (never run on its
# own): everything is created through the real HTTP API as the people of the
# stand, with the real agent, gateway and Terminal client core.
#
# What must exist for the rest to make sense stops the seeding (`must`);
# everything else is recorded in $STATE/seed-report.txt as OK or FAILED and
# the seeding goes on — the report is the honest list of what is there.
# shellcheck shell=bash

REPORT=""
ok() { echo "OK      $*" | tee -a "$REPORT"; }
failed() { echo "FAILED  $*" | tee -a "$REPORT"; }
must() { # <what> <command…>
  local what=$1
  shift
  if "$@" >>"$LOGS/seed.log" 2>&1; then ok "$what"; else failed "$what"; die "seeding cannot continue: $what (log: $LOGS/seed.log)"; fi
}
item() { # <what> <command…>
  local what=$1
  shift
  if "$@" >>"$LOGS/seed.log" 2>&1; then ok "$what"; else failed "$what"; fi
}
valid_id() { [ -n "$1" ] && [ "$1" != null ]; }
# api_is <login> <jq test> <METHOD> <path> [json]: the call succeeds and its answer passes the test.
api_is() {
  local login=$1 test=$2
  shift 2
  api_as "$login" "$@" | jq -e "$test"
}
jq_is() { jq -e "$1" <<<"$2"; } # <jq test> <json>
remember() { # <key> <value>
  local tmp
  tmp="$(mktemp)"
  jq --arg k "$1" --arg v "$2" '.[$k] = $v' "$STATE/seed.json" >"$tmp" && mv "$tmp" "$STATE/seed.json"
}

# ── the Terminal client core, one long-lived process per signed-in person
#    (as in run.sh; the device is named after $HOSTNAME) ──
client_start() { # <login> <device name>
  mkdir -p "$STATE/clients/$1"
  coproc CLIENT { exec env HOSTNAME="$2" "$CLIENT_BIN" "$STATE/clients/$1" "$URL" 2>>"$LOGS/client-$1.log"; }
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
client_ask() { # <timeout secs> <command…>
  local timeout=$1
  shift
  client_send "$*"
  client_read "$1" "$timeout" || ANSWER='{}'
}
client_stop() {
  client_send quit || true
  wait "$CLIENT_PID" 2>/dev/null || true
}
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

seed_people() {
  local p login role name id
  must "owner: first sign-in (password change, TOTP enrolment)" \
    ctl_as owner signin "$(email_of owner)" "$(initial_of owner)" "$(password_of owner)"
  remember member_owner "$(api_as owner GET /api/v1/me | jq -r '.member.id')"
  for p in "${PEOPLE[@]}"; do
    IFS=: read -r login role name <<<"$p"
    [ "$login" != owner ] || continue
    id="$(api_as owner POST /api/v1/admin/members "$(jq -nc --arg l "$login" --arg e "$(email_of "$login")" \
      --arg n "$name" --arg r "$role" --arg p "$(initial_of "$login")" \
      '{login:$l,email:$e,displayName:$n,role:$r,initialPassword:$p}')" | jq -r '.id')"
    must "member $login ($role)" valid_id "$id"
    remember "member_$login" "$id"
    must "$login: first sign-in (password change, TOTP enrolment)" \
      ctl_as "$login" signin "$(email_of "$login")" "$(initial_of "$login")" "$(password_of "$login")"
  done
}

seed_catalog() {
  local name id
  for name in Web Billing Internal; do
    id="$(api_as owner POST /api/v1/admin/groups "$(jq -nc --arg n "$name" '{name:$n,principal:null}')" | jq -r '.id')"
    must "group $name" valid_id "$id"
    remember "group_$name" "$id"
  done
  server() { # <key> <name> <port> <environment> <group key or ""> <osUsers json> <notes>
    local group=null sid
    [ -z "$5" ] || group="\"$(seed_value ".group_$5")\""
    sid="$(api_as owner POST /api/v1/admin/servers "$(jq -nc --arg n "$2" --argjson p "$3" --arg e "$4" \
      --argjson g "$group" --argjson u "$6" --arg notes "$7" \
      '{name:$n,host:"127.0.0.1",port:$p,environment:$e,groupId:$g,osUsers:$u,notes:$notes}')" | jq -r '.id')"
    must "server $2 ($4, 127.0.0.1:$3)" valid_id "$sid"
    remember "server_$1" "$sid"
  }
  server web web-01 "$(target_port web)" staging Web \
    '[{"user":"deploy","principals":["env-staging"]},{"user":"ops","principals":["grp-web"]}]' \
    "Стенд: напрямую, с агентом. Два пользователя ОС."
  server billing billing-db "$(target_port billing)" production Billing \
    '[{"user":"deploy","principals":["env-prod","grp-billing"]}]' \
    "Стенд: только через шлюз, с записью. Доступ по запросу."
  server app app-test "$(target_port app)" testing Internal \
    '[{"user":"deploy","principals":["env-test"]}]' \
    "Стенд: напрямую или через шлюз (с записью, SFTP через шлюз разрешён)."
  server legacy legacy-box "$(target_port legacy)" development "" \
    '[{"user":"deploy","principals":["env-dev"]}]' \
    "Стенд: без агента и не подготовлен — для «Подготовить сервер»."
  item "billing-db: gateway only, sessions recorded" \
    api_is owner '.settings.access == "gateway" and .settings.recordSessions' \
    PUT "/api/v1/admin/servers/$(seed_value .server_billing)/gateway" \
    '{"access":"gateway","recordSessions":true,"allowSftp":false}'
  item "app-test: direct or gateway, recorded through the gateway, SFTP allowed" \
    api_is owner '.settings.access == "both" and .settings.allowSftp' \
    PUT "/api/v1/admin/servers/$(seed_value .server_app)/gateway" \
    '{"access":"both","recordSessions":true,"allowSftp":true}'
}

policy() { # <key> <json> — created by the owner
  local id
  id="$(api_as owner POST /api/v1/admin/policies "$2" | jq -r '.id')"
  must "policy $(jq -r .name <<<"$2")" valid_id "$id"
  remember "policy_$1" "$id"
}
seed_policies() {
  local alice bob approver
  alice="$(seed_value .member_alice)" bob="$(seed_value .member_bob)" approver="$(seed_value .member_approver)"
  policy web "$(jq -nc --arg a "$alice" --arg b "$bob" --arg g "$(seed_value .group_Web)" \
    '{name:"Веб-команда: staging",subjects:{memberIds:[$a,$b],roles:[],idpGroups:[]},environments:["staging"],
      groupIds:[$g],ttlSecs:3600,permitPortForwarding:true,permitAgentForwarding:false,sourceAddresses:[],enabled:true}')"
  policy testing '{"name":"Тестовые серверы: всем","subjects":{"memberIds":[],"roles":["owner","admin","member"],"idpGroups":[]},
    "environments":["testing"],"groupIds":[],"ttlSecs":1800,"permitPortForwarding":false,"permitAgentForwarding":false,
    "sourceAddresses":[],"enabled":true}'
  policy dev '{"name":"Администраторы: development","subjects":{"memberIds":[],"roles":["owner","admin"],"idpGroups":[]},
    "environments":["development"],"groupIds":[],"ttlSecs":3600,"permitPortForwarding":false,"permitAgentForwarding":false,
    "sourceAddresses":[],"enabled":true}'
  policy onrequest "$(jq -nc --arg a "$alice" --arg b "$bob" --arg ap "$approver" --arg g "$(seed_value .group_Billing)" \
    '{name:"Production: по запросу",subjects:{memberIds:[$a,$b],roles:[],idpGroups:[]},environments:["production"],
      groupIds:[$g],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,sourceAddresses:[],enabled:true,
      requiresApproval:true,approverMemberIds:[$ap],maxRequestSecs:28800}')"
}

seed_gateway() {
  local id enroll
  id="$(api_as owner POST /api/v1/admin/gateways "$(jq -nc --arg a "127.0.0.1:$GW_PORT" \
    '{name:"gw-stand",address:$a,egressAddresses:["127.0.0.1/32"]}')" | jq -r '.id')"
  must "gateway gw-stand (127.0.0.1:$GW_PORT)" valid_id "$id"
  remember gateway "$id"
  cat >"$STATE/gateway/gateway.toml" <<TOML
listen = "127.0.0.1:$GW_PORT"
state_dir = "$STATE/gateway/state"
insecure_http = true
TOML
  enroll="$(api_as owner POST "/api/v1/admin/gateways/$id/enroll" '{}')"
  gateway_enroll() {
    jq -r '.token' <<<"$enroll" |
      "$GATEWAY_BIN" --config "$STATE/gateway/gateway.toml" enroll --server "$URL" --token-file -
  }
  must "jafari-team-gateway enroll" gateway_enroll
  gateway_up
  gateway_seen() { [ "$(api_as owner GET "/api/v1/admin/gateways/$id" | jq -r '"\(.enrolled) \(.hostCertificate)"')" = "true true" ]; }
  must "gateway running: enrolled, host certificate" wait_for 30 gateway_seen
  remember hostCa "$(api_as owner GET /api/v1/admin/cas | jq -r '[.[] | select(.kind=="host" and .active)][0].publicKey')"
}

seed_agents() {
  local name c sid token
  for name in web billing app; do
    c="jafari-stand-$name"
    sid="$(seed_value ".server_$name")"
    token="$(api_as owner POST "/api/v1/admin/servers/$sid/enroll" '{}' | jq -r '.token')"
    # The token on standard input into a root-only file, never on a command
    # line; plain http to a loopback address needs the agent's test-only flag.
    printf '%s\n' "$token" | docker exec -i "$c" sh -c 'umask 077 && cat >/root/enroll-token'
    must "agent on $name: enrolled" docker exec "$c" sh -c \
      "jafari-team-agent enroll --server $URL --token-file /root/enroll-token --insecure-http && rm -f /root/enroll-token"
    applied() {
      docker exec "$c" test -s /etc/ssh/ssh_host_ed25519_key-cert.pub &&
        docker exec "$c" test -s /etc/ssh/jafari-team/principals/deploy &&
        docker exec "$c" sshd -T | grep -qi '^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub' &&
        [ "$(api_as owner GET "/api/v1/admin/servers/$sid" | jq -r '"\(.agent.enrolled) \(.agent.hostCertificate)"')" = "true true" ]
    }
    must "agent on $name: bundle applied, seen by the Team Server" wait_for 60 applied
  done
  gw_only() { docker exec jafari-stand-billing grep -q '^gw-' /etc/ssh/jafari-team/principals/deploy &&
    ! docker exec jafari-stand-billing grep -q '^env-' /etc/ssh/jafari-team/principals/deploy; }
  item "billing-db accepts only the gateway's principal (no direct way in)" wait_for 60 gw_only
}

# What the recorded sessions show.
SHOW_1='hostname; uptime; df -h / | tail -n 1; id'
SHOW_2='ls -la /etc/ssh/jafari-team; cat /etc/ssh/jafari-team/principals/deploy; date'

seed_sessions() {
  local web billing app request live bob_serial denied
  web="$(seed_value .server_web)" billing="$(seed_value .server_billing)" app="$(seed_value .server_app)"

  # alice: a direct session, an approved access request, recorded sessions.
  must "alice signs in with the Terminal client core (device alice-laptop)" client_login alice alice-laptop
  client_ask 30 servers
  item "alice's catalog: web-01 and app-test (billing-db only on request)" \
    jq_is '[.servers[].name] | sort == ["app-test","web-01"]' "$ANSWER"
  # A little longer than one command: the agent attributes a login by tying
  # the log line to a live sshd process (see run.sh).
  client_ask 90 connect "$web" deploy 'id -un; sleep 3'
  item "alice: a direct session on web-01 as deploy" client_ran
  client_ask 30 request production 28800 "CHG-1042: обновить схему биллинга на billing-db"
  request="$(jq -r '.request.id' <<<"$ANSWER")"
  item "alice asks for Production for 8 h from her Terminal" valid_id "$request"
  remember request_alice "$request"
  item "approver (a member named in the policy) approves it" api_is approver '.status == "approved"' \
    POST "/api/v1/access/requests/$request/decide" '{"approve":true,"comment":"Согласовано, окно до вечера"}'
  client_ask 60 renew
  client_ask 30 servers
  item "alice's catalog now has billing-db (through the gateway, recorded)" \
    jq_is "[.servers[] | select(.id == \"$billing\")][0] | .access == \"gateway\" and .recorded" "$ANSWER"
  client_ask 60 connect "$billing" deploy "$SHOW_1"
  item "recorded session 1: alice on billing-db through gw-stand (client core)" \
    jq_is '.ok and .gateway == "gw-stand" and .recorded' "$ANSWER"
  client_ask 60 connect "$billing" deploy "$SHOW_2"
  item "recorded session 2: alice on billing-db through gw-stand (client core)" \
    jq_is '.ok and .gateway == "gw-stand" and .recorded' "$ANSWER"
  # A live session ended from the console.
  client_ask 60 hold "$billing" deploy 'echo "долгая операция…"'
  if [ "$(jq -r '.ok' <<<"$ANSWER")" = true ]; then
    local held
    held="$(jq -r '.session' <<<"$ANSWER")"
    live_one() { live="$(api_as admin GET "/api/v1/admin/gateway-sessions?status=live" | jq -r '.items[0].id // empty')"; [ -n "$live" ]; }
    if wait_for 20 live_one && live_one; then
      api_as admin POST "/api/v1/admin/gateway-sessions/$live/terminate" \
        '{"reason":"Стенд: сессия завершена администратором из консоли"}' >>"$LOGS/seed.log" 2>&1 || true
      ended() { [ "$(api_as admin GET "/api/v1/admin/gateway-sessions/$live" | jq -r '.status')" = terminated ]; }
      item "a live gateway session terminated by admin from the console" wait_for 30 ended
    else
      failed "a live gateway session terminated by admin from the console (no live session seen)"
    fi
    client_ask 10 close "$held"
  else
    failed "a live gateway session terminated by admin from the console (hold: $ANSWER)"
  fi
  client_ask 30 flush
  client_stop

  # Two interactive sessions with plain OpenSSH (a second device of alice),
  # typed on a pseudo-terminal: these are the recordings worth watching.
  typed_session() { recorded_session "$@" >/dev/null; }
  item "recorded session 3: alice, interactive shell on app-test with plain ssh through the gateway" \
    typed_session app-test 'hostname && uptime' 'df -h / | tail -n 2' 'ls -la /etc/ssh/jafari-team' \
    'cat /etc/motd' 'echo "проверка после выкладки: всё в порядке"'
  item "recorded session 4: alice, interactive shell on billing-db (Production, by her grant)" \
    typed_session billing-db 'whoami && hostname' 'ps aux | head -n 8' 'free -m' \
    'tail -n 3 /etc/ssh/sshd_config.d/10-stand.conf' 'echo "CHG-1042: схема обновлена"'
  recorded() { [ "$(api_as owner GET "/api/v1/admin/recordings?limit=50" | jq -r '[.items[] | select(.status != "live" and .recorded)] | length')" -ge 4 ]; }
  item "at least four finished recordings on the Team Server" wait_for 30 recorded

  # bob: a direct session, a denied request, a pending one, a revoked certificate.
  must "bob signs in with the Terminal client core (device bob-desktop)" client_login bob bob-desktop
  bob_serial="$(jq -r '.status.certificate.serial' <<<"$ANSWER")"
  client_ask 90 connect "$web" ops 'id -un; sleep 3'
  item "bob: a direct session on web-01 as ops" client_ran
  client_ask 30 flush
  browser bob
  denied="$(api_as bob POST /api/v1/access/requests "$(jq -nc --arg g "$(seed_value .group_Billing)" \
    '{environment:null,groupId:$g,durationSecs:14400,reason:"Хочу посмотреть, что там в биллинге"}')" | jq -r '.id')"
  item "bob asks for the group Billing; admin denies it with a comment" api_is admin '.status == "denied"' \
    POST "/api/v1/access/requests/$denied/decide" '{"approve":false,"comment":"Нужен номер задачи и конкретная цель"}'
  client_ask 30 request production 3600 "INC-2231: проверить зависшие платежи на billing-db"
  item "bob asks for Production for 1 h — left pending for the approver" valid_id "$(jq -r '.request.id' <<<"$ANSWER")"
  client_stop
  item "admin revokes bob's certificate (serial $bob_serial): the revocation list has an entry" \
    api_is admin '.krlVersion >= 1' POST /api/v1/admin/revocations "$(jq -nc --arg s "$bob_serial" \
      '{kind:"certificate",target:$s,reason:"Стенд: сертификат скопирован на чужой компьютер"}')"
}

seed_security() {
  local web webc=jafari-stand-web put cert second port
  web="$(seed_value .server_web)" port="$(target_port web)"
  known_hosts

  # A login that goes around the team: a plain key in authorized_keys.
  ssh-keygen -q -t ed25519 -N '' -C stand-legacy -f "$STATE/keys/legacy_key"
  docker exec -i "$webc" sh -c 'install -d -o legacy -g legacy -m 700 /home/legacy/.ssh &&
    cat >/home/legacy/.ssh/authorized_keys && chown legacy:legacy /home/legacy/.ssh/authorized_keys &&
    chmod 600 /home/legacy/.ssh/authorized_keys' <"$STATE/keys/legacy_key.pub"
  ssh -F /dev/null -i "$STATE/keys/legacy_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -p "$port" legacy@127.0.0.1 'sleep 3; true' >>"$LOGS/seed.log" 2>&1 || true
  bypass() { [ "$(api_as owner GET "/api/v1/admin/audit?limit=20&kind=sshd.accepted.bypass" | jq -r '.items | length')" -ge 1 ]; }
  item "a login to web-01 with a plain key is on record (sshd.accepted.bypass + notification)" wait_for 40 bypass

  # Break-glass: allowed for deploy on web-01, one certificate used, one revoked.
  put="$(api_as owner GET "/api/v1/admin/servers/$web" | jq -c \
    '{name,host,port,environment,groupId,osUsers,notes,breakGlassUsers:["deploy"],enforceCertificatesOnly:(.enforceCertificatesOnly // false)}')"
  item "web-01 accepts break-glass certificates for deploy" \
    api_is owner '.breakGlassUsers == ["deploy"]' PUT "/api/v1/admin/servers/$web" "$put"
  ssh-keygen -q -t ed25519 -N '' -C break-glass-envelope -f "$STATE/keys/breakglass"
  cert="$(api_as owner POST /api/v1/admin/break-glass "$(jq -nc --arg k "$(cat "$STATE/keys/breakglass.pub")" \
    '{publicKey:$k,label:"safe-envelope-1",ttlDays:30,justification:"Аварийный доступ на случай недоступности Team Server; конверт в сейфе офиса"}')")" || cert='{}'
  if valid_id "$(jq -r '.info.id' <<<"$cert")"; then
    ok "break-glass certificate safe-envelope-1 issued by the owner"
    jq -r '.certificate' <<<"$cert" >"$STATE/keys/breakglass-cert.pub"
    bg_ready() { docker exec "$webc" grep -q '^break-glass$' /etc/ssh/jafari-team/principals/deploy; }
    wait_for 40 bg_ready || true
    bg_login() {
      ssh -F /dev/null -i "$STATE/keys/breakglass" -o CertificateFile="$STATE/keys/breakglass-cert.pub" -o IdentitiesOnly=yes \
        -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$STATE/keys/known_hosts" -o LogLevel=ERROR \
        -p "$port" deploy@127.0.0.1 'id -un; sleep 3'
    }
    item "the break-glass certificate logs in to web-01 as deploy" bg_login
    bg_used() { [ "$(api_as owner GET "/api/v1/admin/audit?limit=20&kind=breakglass.used" | jq -r '.items | length')" -ge 1 ]; }
    item "…and its use is on record (breakglass.used, a critical notification)" wait_for 40 bg_used
  else
    failed "break-glass certificate safe-envelope-1 issued by the owner"
  fi
  ssh-keygen -q -t ed25519 -N '' -C break-glass-old -f "$STATE/keys/breakglass-old"
  second="$(api_as owner POST /api/v1/admin/break-glass "$(jq -nc --arg k "$(cat "$STATE/keys/breakglass-old.pub")" \
    '{publicKey:$k,label:"old-envelope",ttlDays:7,justification:"Прежний конверт — заменён новым"}')" | jq -r '.info.id')" || second=""
  item "a second break-glass certificate, revoked by the owner" api_is owner '.revokedAt != null' \
    POST "/api/v1/admin/break-glass/$second/revoke" '{"comment":"Конверт вскрыт при инвентаризации"}'

  # Five wrong passwords: a lock-out of bob's account (30 s) and its notification.
  local n
  for n in 1 2 3 4 5; do
    ctl_as bob raw POST /api/v1/auth/local "$(jq -nc --arg e "$(email_of bob)" \
      '{email:$e,password:"not-the-password-0",totp:null,login:null}')" >/dev/null
  done
  lockout() { [ "$(api_as owner GET "/api/v1/admin/notifications?kind=login.lockout" | jq -r 'length')" -ge 1 ]; }
  item "five wrong passwords for bob: login.lockout notification" wait_for 10 lockout
}

seed_four_eyes() {
  local settings answer billing put change
  billing="$(seed_value .server_billing)"
  settings="$(api_as owner GET /api/v1/admin/settings/security | jq -c '.fourEyes = true')"
  item "the owner switches «четыре глаза» on" \
    api_is owner '.fourEyes == true' PUT /api/v1/admin/settings/security "$settings"
  # admin proposes a permanent Production policy: it waits for a second person.
  answer="$(raw_as admin POST /api/v1/admin/policies "$(jq -nc --arg a "$(seed_value .member_alice)" \
    --arg g "$(seed_value .group_Billing)" \
    '{name:"Биллинг: постоянный Production",subjects:{memberIds:[$a],roles:[],idpGroups:[]},environments:["production"],
      groupIds:[$g],ttlSecs:1800,permitPortForwarding:false,permitAgentForwarding:false,sourceAddresses:[],enabled:true}')")"
  pending_202() { # <jq test>: the last answer is 202 with a pending change that passes the test
    [ "$(head -1 <<<"$answer")" = 202 ] && tail -n +2 <<<"$answer" | jq -e "$1"
  }
  item "admin proposes a permanent Production policy: 202, pending for a second administrator" \
    pending_202 '.status == "pending" and .kind == "policy.create"'
  # admin proposes one more OS user on the PROD server; the owner rejects it.
  put="$(api_as admin GET "/api/v1/admin/servers/$billing" | jq -c \
    '{name,host,port,environment,groupId,notes,breakGlassUsers:(.breakGlassUsers // []),enforceCertificatesOnly:(.enforceCertificatesOnly // false),
      osUsers:(.osUsers + [{user:"postgres",principals:["grp-billing"]}])}')"
  answer="$(raw_as admin PUT "/api/v1/admin/servers/$billing" "$put")"
  change="$(tail -n +2 <<<"$answer" | jq -r '.id // empty')"
  item "admin proposes the OS user postgres on billing-db: 202, pending" pending_202 '.kind == "server.update"'
  item "…and the owner rejects it with a comment" api_is owner '.status == "rejected"' \
    POST "/api/v1/admin/pending-changes/$change/reject" \
    '{"comment":"Под postgres не входим: используйте deploy и sudo -u postgres"}'
}

seed_all() {
  REPORT="$STATE/seed-report.txt"
  : >"$REPORT"
  [ -f "$STATE/seed.json" ] || echo '{}' >"$STATE/seed.json"
  say "seeding (a few minutes: every sign-in waits for a fresh TOTP code)…"
  seed_people
  seed_catalog
  seed_policies
  seed_gateway
  seed_agents
  seed_sessions
  seed_security
  seed_four_eyes
  item "the audit chain verifies" api_is owner '.ok == true' GET /api/v1/admin/audit/verify
  say "seeded: $(grep -c '^OK' "$REPORT" || true) ok, $(grep -c '^FAILED' "$REPORT" || true) failed ($REPORT)"
}
