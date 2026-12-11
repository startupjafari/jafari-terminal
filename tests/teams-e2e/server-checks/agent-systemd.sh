#!/usr/bin/env bash
# The agent under a real systemd (OPEN_DETAILS D-36, release checklist item 42).
#
# For each distribution: a container with systemd as PID 1 and the stock
# OpenSSH server; the agent's deb or rpm (nfpm, packaging/team-agent) is
# installed and the server enrolled with the command from the admin
# (ADMIN_GUIDE §9.1, `--ca-file` for the test CA). Then: the service is
# active, `systemd-analyze security` is recorded, `sshd -t` passes, the agent
# reloaded sshd from inside its sandbox, a member's certificate login works
# (host certificate checked against the team's host CA), and disabling the
# member refuses a new login and ends the open session within the poll
# interval.
#
#   tests/teams-e2e/server-checks/agent-systemd.sh [rocky9] [debian12]
#
# Output of systemctl/systemd-analyze goes to $JAFARI_CHECKS_DIR/logs.
# JAFARI_CHECKS_KEEP=1 leaves the containers running.
source "$(dirname "$0")/lib.sh"
DISTROS=("$@")
[ ${#DISTROS[@]} -gt 0 ] || DISTROS=(rocky9 debian12)

finish() {
  local code=$?
  set +e
  [ -n "${JAFARI_CHECKS_KEEP:-}" ] || cleanup_all
  summary || code=1
  exit "$code"
}
trap finish EXIT

ensure_server_image
ensure_agent_packages >/dev/null
start_client
start_pg
start_ts
owner_signin
pass "Team Server $(docker exec "$TS" jafari-team-server version 2>/dev/null || true) up with its own TLS, owner signed in"
trust_host_ca

# run_in <container> <shell command>
run_in() { docker exec "$1" sh -c "$2"; }

check_distro() {
  local d=$1 c="srv-$1" img unit_ssh pkg install
  img="$(fixture_image "$d-systemd")"
  case "$d" in
    rocky9) unit_ssh=sshd pkg="$(ls "$DIR"/pkg/*.rpm)" install="dnf -y -q install /pkg/$(basename "$pkg")" ;;
    debian12) unit_ssh=ssh pkg="$(ls "$DIR"/pkg/*.deb)" install="apt-get install -y -q /pkg/$(basename "$pkg")" ;;
    *) die "unknown distribution $d" ;;
  esac
  say "── $d ──"
  docker rm -f -v "$c" >/dev/null 2>&1 || true
  docker run -d --name "$c" --hostname "$c" --network "$NET" --privileged --cgroupns=private \
    --tmpfs /run --tmpfs /run/lock -v "$DIR/pkg:/pkg:ro" -v "$DIR/tls/ca.pem:/root/team-ca.pem:ro" \
    "$img" >/dev/null
  wait_for 60 sh -c "docker exec $c systemctl is-system-running 2>/dev/null | grep -Eq 'running|degraded'" ||
    die "$d: systemd did not come up"
  eq "$d: systemd is PID 1" "$(run_in "$c" 'cat /proc/1/comm')" "systemd"
  run_in "$c" "systemctl --version | head -1; sshd -V 2>&1 | head -1; cat /etc/os-release | grep PRETTY" \
    >"$LOGS/$d-versions.txt" 2>&1 || true
  say "$(tr '\n' ' ' <"$LOGS/$d-versions.txt")"
  check "$d: sshd is active before anything" run_in "$c" "systemctl is-active $unit_ssh"
  run_in "$c" "getenforce 2>/dev/null || echo 'no SELinux tools'" >"$LOGS/$d-selinux.txt" 2>&1 || true

  # ── the package ──
  run_in "$c" "$install" >"$LOGS/$d-install.log" 2>&1 || { cat "$LOGS/$d-install.log"; die "$d: installing $(basename "$pkg")"; }
  pass "$d: $(basename "$pkg") installed"
  eq "$d: the unit is installed and enabled, not started before enrolment (ConditionPathExists)" \
    "$(run_in "$c" 'systemctl is-enabled jafari-team-agent; systemctl is-active jafari-team-agent' | tr '\n' ' ')" \
    "enabled inactive "

  # ── catalog, enrolment with the command from the admin ──
  local server_id enroll cmd
  server_id="$(api POST /api/v1/admin/servers "$(jq -nc --arg h "$c" \
    '{name:$h,host:$h,port:22,environment:"testing",groupId:null,
      osUsers:[{user:"deploy",principals:["env-test"]}],notes:"systemd check"}')" | jq -r '.id')"
  enroll="$(api POST "/api/v1/admin/servers/$server_id/enroll" '{}')"
  # The admin's three lines, with `--ca-file` for the test CA (§9.1: "если
  # сертификат Team Server выдан внутренним УЦ"). Root here, sudo stays.
  cmd="$(jq -r '.installCommand' <<<"$enroll" | sed 's|--token-stdin|--ca-file /root/team-ca.pem --token-stdin|')"
  docker exec "$c" bash -c "$cmd" >"$LOGS/$d-enroll.log" 2>&1 ||
    { cat "$LOGS/$d-enroll.log"; die "$d: the enrolment command from the admin"; }
  pass "$d: the admin's enrolment command (token on standard input, then systemctl enable --now)"
  wait_for 30 run_in "$c" "systemctl is-active jafari-team-agent" || true
  run_in "$c" "systemctl status --no-pager jafari-team-agent" >"$LOGS/$d-systemctl-status.txt" 2>&1 || true
  eq "$d: systemctl is-active jafari-team-agent" "$(run_in "$c" 'systemctl is-active jafari-team-agent')" "active"
  run_in "$c" "systemd-analyze security --no-pager jafari-team-agent" >"$LOGS/$d-analyze-security.txt" 2>&1 || true
  say "$d: $(grep -i 'overall exposure' "$LOGS/$d-analyze-security.txt" || echo 'systemd-analyze security: no verdict')"
  run_in "$c" "systemd-analyze verify /usr/lib/systemd/system/jafari-team-agent.service" \
    >"$LOGS/$d-analyze-verify.txt" 2>&1 || true
  eq "$d: systemd-analyze verify has nothing to say about the unit" \
    "$(grep -c 'jafari-team-agent' "$LOGS/$d-analyze-verify.txt" || true)" "0"

  applied() {
    run_in "$c" 'test -s /etc/ssh/ssh_host_ed25519_key-cert.pub && test -s /etc/ssh/jafari-team/principals/deploy' &&
      run_in "$c" 'sshd -T | grep -qi "^trustedusercakeys /etc/ssh/jafari-team/user_ca.pub"'
  }
  check "$d: the agent applied the bundle (user CA, principals, host certificate)" wait_for 40 applied
  check "$d: sshd -t passes" run_in "$c" "sshd -t"
  check "$d: jafari-team-agent status: healthy (exit 0)" run_in "$c" "jafari-team-agent status"
  run_in "$c" "jafari-team-agent status" >"$LOGS/$d-agent-status.txt" 2>&1 || true
  # The reload went through systemd from inside the sandbox: the ssh unit
  # logged a reload, and the agent logged no error doing it.
  check "$d: sshd was reloaded by systemd (journal of the $unit_ssh unit)" \
    sh -c "docker exec $c journalctl -u $unit_ssh --no-pager | grep -Eq 'Reload(ed|ing)'"
  run_in "$c" "journalctl -u jafari-team-agent --no-pager" >"$LOGS/$d-agent-journal.txt" 2>&1 || true
  eq "$d: no error or warning in the agent's journal" \
    "$(grep -Eci ' (ERROR|WARN) |denied|operation not permitted' "$LOGS/$d-agent-journal.txt" || true)" "0"

  # ── a member with the certificate ──
  local login="m-$d" member_id policy_id issued
  member_id="$(api POST /api/v1/admin/members "$(jq -nc --arg l "$login" --arg p "$MEMBER_INITIAL" \
    '{login:$l,email:($l+"@checks.test"),displayName:$l,role:"member",initialPassword:$p}')" | jq -r '.id')"
  policy_id="$(api POST /api/v1/admin/policies "$(jq -nc --arg m "$member_id" --arg n "testing-$d" \
    '{name:$n,subjects:{memberIds:[$m],roles:[],idpGroups:[]},environments:["testing"],
      groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
      sourceAddresses:[],enabled:true}')" | jq -r '.id')"
  [ -n "$policy_id" ] && [ "$policy_id" != null ] || die "$d: member and policy"
  issued="$(member_cert "$login@checks.test" "$MEMBER_INITIAL" "$MEMBER_PASSWORD" "$login")" ||
    die "$d: the member's sign-in and certificate"
  eq "$d: certificate issued with principal env-test" "$(jq -r '.principals | join(",")' <<<"$issued")" "env-test"
  eq "$d: SSH login with the team certificate (host certificate checked)" \
    "$(ssh_as "$login" "$c" deploy id -un 2>&1)" "deploy"
  audited() {
    api GET "/api/v1/admin/audit?limit=50&kind=sshd.accepted&serverId=$server_id" |
      jq -e --arg m "$member_id" '[.items[] | select(.memberId == $m)] | length >= 1'
  }
  check "$d: audit: sshd.accepted from journald tied to the member" wait_for 30 audited

  # ── open sessions, then the member is disabled ──
  # Two sessions: a plain command (no terminal) and one with a terminal (-tt).
  open_session() { # <tag> <ssh options> <command>
    docker exec "$CLIENT" rm -f "/work/$login/$1.exit"
    docker exec -d "$CLIENT" sh -c "ssh -F /dev/null $2 -i /work/$login/id_ed25519 \
      -o CertificateFile=/work/$login/id_ed25519-cert.pub -o IdentitiesOnly=yes -o BatchMode=yes \
      -o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=yes deploy@$c '$3' \
      >/work/$login/$1.log 2>&1; echo \$? >/work/$login/$1.exit"
  }
  open_session plain '' 'sleep 600'
  open_session tty '-tt' 'sleep 601'
  session_open() { run_in "$c" "pgrep -u deploy -x sleep | wc -l | grep -qx 2"; }
  check "$d: two open SSH sessions as deploy (plain command, and with a terminal)" wait_for 15 session_open
  # The agent must have the sessions in its table before the revocation.
  sleep $((POLL_SECS + 2))
  api PATCH "/api/v1/admin/members/$member_id" '{"active":false}' >/dev/null || die "$d: disabling the member"
  local t0=$SECONDS
  refused() { ! ssh_as "$login" "$c" deploy true; }
  if wait_for $((POLL_SECS * 4)) refused; then
    pass "$d: a new login with the same certificate is refused $((SECONDS - t0)) s after disabling (poll ${POLL_SECS} s)"
  else
    fail "$d: a new login still works $((SECONDS - t0)) s after disabling"
  fi
  ended() { docker exec "$CLIENT" test -s "/work/$login/plain.exit" -a -s "/work/$login/tty.exit"; }
  if wait_for $((POLL_SECS * 4 + 15)) ended; then
    pass "$d: both open sessions were ended by the server $((SECONDS - t0)) s after disabling ($(docker exec "$CLIENT" sh -c "cat /work/$login/plain.log /work/$login/tty.log" | grep -o 'closed by remote host' | sort -u))"
  else
    fail "$d: an open session is still connected $((SECONDS - t0)) s after disabling"
  fi
  # What was started inside: the terminal session's command gets SIGHUP and
  # ends; a command without a terminal is left running (ADMIN_GUIDE §9.1,
  # «Чего это не делает»).
  sleep 2
  eq "$d: after the end: the terminal session's command is gone, the plain command keeps running" \
    "$(run_in "$c" 'pgrep -u deploy -x -a sleep | grep -o "[0-9]*\$" | sort | tr "\n" " "')" "600 "
  run_in "$c" 'pkill -u deploy -x sleep' || true
  terminated() {
    api GET "/api/v1/admin/audit?limit=50&kind=sshd.terminated&serverId=$server_id" |
      jq -e '.items | length >= 1'
  }
  check "$d: audit: sshd.terminated" wait_for 30 terminated
  api GET "/api/v1/admin/audit?limit=20&serverId=$server_id" >"$LOGS/$d-audit.json" 2>/dev/null || true
  run_in "$c" "journalctl -u jafari-team-agent --no-pager" >"$LOGS/$d-agent-journal.txt" 2>&1 || true
  check "$d: the agent is still active after all that" run_in "$c" "systemctl is-active jafari-team-agent"
  check "$d: sshd -t still passes" run_in "$c" "sshd -t"
  # A restart of the agent keeps it working (state on disk).
  check "$d: systemctl restart jafari-team-agent" run_in "$c" "systemctl restart jafari-team-agent && sleep 3 && systemctl is-active jafari-team-agent && jafari-team-agent status"
}

for d in "${DISTROS[@]}"; do check_distro "$d"; done
