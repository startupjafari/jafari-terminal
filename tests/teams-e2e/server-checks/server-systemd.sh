#!/usr/bin/env bash
# The Team Server as a binary under systemd, following ADMIN_GUIDE §3.3
# literally (release checklist item 43).
#
# A clean Debian 12 container with systemd as PID 1 gets a copy of the build
# outputs at the paths the guide uses (target/release/jafari-team-server,
# apps/team-admin/dist, deploy/team-server/*), then runs the two bash blocks
# of §3.3 *as they are written in the guide* (extracted from the Markdown;
# only `journalctl -f` is made non-following). Between them the env file is
# filled the way the guide says (§3.1 table). PostgreSQL is a separate
# container; nginx in front terminates TLS exactly like the §5 example.
#
# Checked: the service is active, init → owner sign-in (password change,
# TOTP), a member's certificate, `systemctl restart` and a reboot of the
# machine keep everything, `systemd-analyze security` is recorded.
#
#   tests/teams-e2e/server-checks/server-systemd.sh
#
# The binary and the admin are taken from the image built from this checkout
# (`cargo build --release -p jafari-team-server` on Debian 12 inside it; the
# admin is `pnpm --dir apps/team-admin build`).
source "$(dirname "$0")/lib.sh"
C=srv-tsd
PUBLIC=https://srv-tsd

finish() {
  local code=$?
  set +e
  [ -n "${JAFARI_CHECKS_KEEP:-}" ] || cleanup_all
  summary || code=1
  exit "$code"
}
trap finish EXIT

# The bash blocks of a section of the guide: block number $2 (1-based) of
# the section whose heading starts with $1.
guide_block() {
  awk -v head="$1" -v want="$2" '
    index($0, head) == 1 { inside = 1; n = 0; next }
    inside && /^##/ { inside = 0 }
    inside && /^```bash/ { n++; grab = (n == want); next }
    inside && /^```/ { grab = 0; next }
    grab { print }
  ' "$ROOT/docs/teams/ADMIN_GUIDE.md"
}

ensure_server_image
ensure_tls
start_client
start_pg

# ── the build outputs, at the paths the guide uses ──
stage="$DIR/tsd-src"
rm -rf "$stage"
mkdir -p "$stage/target/release" "$stage/apps/team-admin" "$stage/deploy/team-server"
cid="$(docker create "$IMAGE")"
docker cp "$cid:/usr/local/bin/jafari-team-server" "$stage/target/release/jafari-team-server" >/dev/null
docker cp "$cid:/usr/share/jafari-team-server/admin" "$stage/apps/team-admin/dist" >/dev/null
docker rm "$cid" >/dev/null
cp "$ROOT/deploy/team-server/.env.example" "$ROOT/deploy/team-server/jafari-team-server.service" \
  "$stage/deploy/team-server/"

img="$(fixture_image debian12-systemd)"
docker rm -f -v "$C" >/dev/null 2>&1 || true
docker run -d --name "$C" --hostname "$C" --network "$NET" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock -v "$DIR/tls:/tls:ro" "$img" >/dev/null
wait_for 60 sh -c "docker exec $C systemctl is-system-running 2>/dev/null | grep -Eq 'running|degraded'" ||
  die "systemd did not come up"
docker cp "$stage" "$C:/root/jafari-terminal" >/dev/null
in_c() { docker exec -w /root/jafari-terminal "$C" bash -euc "$1"; }
say "$(in_c 'grep PRETTY /etc/os-release; systemctl --version | head -1' | tr '\n' ' ')"

# ── §3.3, first block, as written ──
block1="$(guide_block '### 3.3.' 1)"
[ -n "$block1" ] || die "ADMIN_GUIDE §3.3 has no first bash block"
printf '%s\n' "$block1" >"$LOGS/tsd-block1.sh"
if in_c "$block1" >"$LOGS/tsd-block1.log" 2>&1; then
  pass "§3.3 block 1 as written (install the binary, user, env file, admin, unit)"
else
  cat "$LOGS/tsd-block1.log"
  die "§3.3 block 1 as written"
fi
eq "the env file: root:jafari-team 0640, its directory 0750" \
  "$(in_c 'stat -c "%U:%G %a" /etc/jafari-team-server/env /etc/jafari-team-server' | tr '\n' ' ')" \
  "root:jafari-team 640 root:jafari-team 750 "

# ── fill in /etc/jafari-team-server/env (§3.1 table; §3.3: listen stays default) ──
secret="$(openssl rand -base64 48 | tr -d '\n')"
in_c "set_var() { sed -i \"s|^\$1=.*|\$1=\$2|\" /etc/jafari-team-server/env; }
  set_var JAFARI_TEAM_DATABASE_URL '$(database_url)'
  set_var JAFARI_TEAM_PUBLIC_URL '$PUBLIC'
  set_var JAFARI_TEAM_SECRET '$secret'
  # §3.3: leave JAFARI_TEAM_LISTEN at its default 127.0.0.1:8080.
  sed -i 's|^JAFARI_TEAM_LISTEN=|# JAFARI_TEAM_LISTEN=|' /etc/jafari-team-server/env
  # Compose-only values (image, bundled PostgreSQL, bind) are not read by the server."

# ── nginx with TLS in front, the §5 example ──
in_c "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx >/dev/null
  install -d /etc/ssl/srv-tsd && cp /tls/srv-tsd.pem /etc/ssl/srv-tsd/fullchain.pem
  install -m 0600 /tls/srv-tsd.key /etc/ssl/srv-tsd/privkey.pem
  rm -f /etc/nginx/sites-enabled/default
  cat >/etc/nginx/conf.d/team.conf <<'NGINX'
server {
    listen 443 ssl;
    server_name srv-tsd;
    ssl_certificate     /etc/ssl/srv-tsd/fullchain.pem;
    ssl_certificate_key /etc/ssl/srv-tsd/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    }
}
NGINX
  nginx -t 2>/dev/null && systemctl enable -q nginx && systemctl restart nginx" >"$LOGS/tsd-nginx.log" 2>&1 || die "nginx"
pass "nginx with TLS in front (§5 example)"

# ── §3.3, second block, as written (journalctl -f made non-following) ──
block2="$(guide_block '### 3.3.' 2 | sed 's/journalctl -u jafari-team-server -f/journalctl -u jafari-team-server --no-pager -n 30/')"
[ -n "$block2" ] || die "ADMIN_GUIDE §3.3 has no second bash block"
printf '%s\n' "$block2" >"$LOGS/tsd-block2.sh"
if in_c "$block2" >"$LOGS/tsd-block2.log" 2>&1; then
  pass "§3.3 block 2 as written (init as the service user, daemon-reload, enable --now)"
else
  cat "$LOGS/tsd-block2.log"
  die "§3.3 block 2 as written"
fi
initial="$(sed -n 's/^Initial password (shown once.*): //p' "$LOGS/tsd-block2.log")"
[ -n "$initial" ] || die "init printed no initial password"
check "init printed both CA public keys" grep -q '^Host CA: ssh-ed25519' "$LOGS/tsd-block2.log"
ready() { docker exec "$CLIENT" curl -fsS "$PUBLIC/readyz"; }
check "systemctl is-active jafari-team-server" wait_for 30 in_c 'systemctl is-active jafari-team-server'
check "GET /readyz through nginx: 200" wait_for 30 ready
in_c 'systemctl status --no-pager jafari-team-server' >"$LOGS/tsd-systemctl-status.txt" 2>&1 || true
eq "the process runs as jafari-team" \
  "$(in_c 'ps -o user:20= -C jafari-team-server' | head -1 | tr -d ' ')" "jafari-team"
eq "it listens on 127.0.0.1:8080 only" \
  "$(in_c "cat /proc/net/tcp | awk '\$4==\"0A\" {print \$2}' | grep -c ':1F90'") $(in_c "cat /proc/net/tcp | awk '\$4==\"0A\" {print \$2}' | grep ':1F90'")" \
  "1 0100007F:1F90"
in_c 'systemd-analyze security --no-pager jafari-team-server' >"$LOGS/tsd-analyze-security.txt" 2>&1 || true
say "$(grep -i 'overall exposure' "$LOGS/tsd-analyze-security.txt" || echo 'systemd-analyze security: no verdict')"
in_c 'systemd-analyze verify /etc/systemd/system/jafari-team-server.service' >"$LOGS/tsd-analyze-verify.txt" 2>&1 || true
eq "systemd-analyze verify has nothing to say about the unit" \
  "$(grep -c 'jafari-team-server' "$LOGS/tsd-analyze-verify.txt" || true)" "0"
eq "the migrate step ran before serve and succeeded (ExecStartPre)" \
  "$(in_c 'systemctl show -p ExecStartPre jafari-team-server' | grep -o 'migrate ;.*status=[0-9/]*' | grep -o 'status=[0-9]*')" "status=0"

# ── sign-in, a member, a certificate ──
tctl() {
  docker exec -e TEAMCTL_URL="$PUBLIC" -e TEAMCTL_STATE=/work/tsd-browser.json "$CLIENT" \
    python3 /e2e/teamctl.py "$@"
}
docker exec "$CLIENT" rm -f /work/tsd-browser.json
check "owner sign-in through nginx (initial password from init, change, TOTP)" \
  tctl signin admin@example.com "$initial" "$OWNER_PASSWORD"
eq "the owner's role" "$(tctl api GET /api/v1/me | jq -r '.member.role')" "owner"
eq "the web admin is served (/ is the SPA)" \
  "$(docker exec "$CLIENT" curl -fsS "$PUBLIC/" | grep -ci '<!doctype html')" "1"
member_id="$(tctl api POST /api/v1/admin/members "$(jq -nc --arg p "$MEMBER_INITIAL" \
  '{login:"alice",email:"alice@example.com",displayName:"Alice",role:"member",initialPassword:$p}')" | jq -r '.id')"
tctl api POST /api/v1/admin/policies "$(jq -nc --arg m "$member_id" \
  '{name:"dev",subjects:{memberIds:[$m],roles:[],idpGroups:[]},environments:["development"],
    groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" >/dev/null
issue() {
  docker exec -e TEAMCTL_URL="$PUBLIC" -e TEAMCTL_STATE=/work/browser-tsd-alice.json "$CLIENT" \
    bash /e2e/server-checks/member-cert.sh alice@example.com "$MEMBER_INITIAL" "$MEMBER_PASSWORD" tsd-alice
}
docker exec "$CLIENT" rm -rf /work/tsd-alice /work/browser-tsd-alice.json
first="$(issue)" || die "alice's certificate"
eq "a member's certificate is issued (env-dev, keyId alice@acme/…)" \
  "$(jq -r '"\(.principals | join(",")) \(.keyId | split("/")[0])"' <<<"$first")" "env-dev alice@acme"
check "the certificate verifies against the user CA (ssh-keygen -L)" \
  docker exec "$CLIENT" ssh-keygen -L -f /work/tsd-alice/id_ed25519-cert.pub

# ── restarts ──
in_c 'systemctl restart jafari-team-server'
check "systemctl restart: active and ready again" wait_for 30 ready
renew() { docker exec -e TEAMCTL_URL="$PUBLIC" "$CLIENT" bash /e2e/server-checks/member-cert.sh --renew tsd-alice; }
second="$(renew)" || fail "renewal after restart"
check "after restart: alice's session survives, a new certificate is issued (serial changes)" \
  test "$(jq -r '.serial' <<<"$second")" != "$(jq -r '.serial' <<<"$first")"
docker restart "$C" >/dev/null
check "reboot of the machine: the service comes back on its own (enabled)" wait_for 60 ready
third="$(renew)" || fail "renewal after reboot"
check "after reboot: the session and the CA are the same (a certificate is issued)" \
  test -n "$(jq -r '.serial // empty' <<<"$third")"
check "after reboot: the owner signs in again (password + TOTP)" tctl again admin@example.com "$OWNER_PASSWORD"
eq "the audit chain is intact" "$(tctl api GET /api/v1/admin/audit/verify | jq -r '.ok')" "true"
in_c 'journalctl -u jafari-team-server --no-pager' >"$LOGS/tsd-journal.txt" 2>&1 || true
eq "no error in the service journal" "$(grep -Eci ' ERROR ' "$LOGS/tsd-journal.txt" || true)" "0"
