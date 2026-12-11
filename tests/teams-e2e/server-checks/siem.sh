#!/usr/bin/env bash
# SIEM export (ADMIN_GUIDE §11, API.md §5.6; release checklist item 45).
#
#   syslog: rsyslog with a TLS listener (gtls) and a certificate of the test
#           CA. The Team Server trusts the system roots only, so first it
#           must refuse (unknown issuer); with the test CA added to its
#           roots (SSL_CERT_FILE) the records arrive; a listener with a
#           certificate of another CA is refused again, and what piled up
#           meanwhile arrives once the target is right (nothing is lost).
#   webhook: an HTTPS receiver; JSON body {space, records}, bearer token.
#
# Events: owner sign-in (member.login), a certificate (certificate.issue),
# its revocation (certificate.revoke), a failed sign-in (member.login.failed).
#
#   tests/teams-e2e/server-checks/siem.sh
source "$(dirname "$0")/lib.sh"

finish() {
  local code=$?
  set +e
  [ -n "${JAFARI_CHECKS_KEEP:-}" ] || cleanup_all
  summary || code=1
  exit "$code"
}
trap finish EXIT

ensure_server_image
ensure_tls
start_client
start_pg
# First as shipped: the image's system roots only.
start_ts
owner_signin

syslog_img="$(fixture_image rsyslog)"
mkdir -p "$DIR/siem"
rm -f "$DIR/siem/"*
chmod 0777 "$DIR/siem"
run_syslog() { # <container name> <cert name>
  docker rm -f "$1" >/dev/null 2>&1 || true
  docker run -d --name "$1" --network "$NET" \
    -v "$DIR/tls/ca.pem:/cert/ca.pem:ro" -v "$DIR/tls/$2.pem:/cert/cert.pem:ro" \
    -v "$DIR/tls/$2.key:/cert/key.pem:ro" "$syslog_img" >/dev/null
}
run_syslog srv-syslog srv-syslog
run_syslog srv-syslog-rogue srv-syslog-rogue
run_hook() { # <container name> <cert name>
  docker rm -f "$1" >/dev/null 2>&1 || true
  docker run -d --name "$1" --network "$NET" -v "$DIR/tls:/tls:ro" -v "$HERE/hook.py:/hook.py:ro" \
    -v "$DIR/siem:/out" python:3-slim python3 /hook.py "/tls/$2.pem" "/tls/$2.key" >/dev/null
}
run_hook srv-hook srv-hook
run_hook srv-hook-rogue srv-hook-rogue
sleep 2

set_siem() { # <SiemSettings JSON or null>
  local settings
  settings="$(api GET /api/v1/admin/settings | jq --argjson s "$1" '.siem = $s')"
  api PUT /api/v1/admin/settings "$settings" >/dev/null
}
syslog_lines() { docker exec srv-syslog sh -c 'cat /var/log/remote/team.log 2>/dev/null' || true; }
syslog_has() { syslog_lines | grep " jafari-team-server - $1 - " >/dev/null; }
ts_log_has() { docker logs "$TS" 2>&1 | grep -F "$1"; }
mark_log() { docker logs "$TS" 2>&1 | wc -l; }
log_since() { docker logs "$TS" 2>&1 | tail -n +"$(($1 + 1))"; }

# ── syslog over TLS, the image's own roots: refused ──
m="$(mark_log)"
set_siem '{"kind":"syslog","target":"srv-syslog:6514","tls":true,"token":""}'
refused_unknown() { log_since "$m" | grep 'SIEM export failed' >/dev/null; }
if wait_for 20 refused_unknown; then
  pass "syslog TLS to a certificate of a CA the system does not trust: refused"
  say "the server's words: $(log_since "$m" | grep 'SIEM export failed' | head -1 | sed 's/.*SIEM export failed/SIEM export failed/' | cut -c1-220)"
else
  fail "syslog TLS with an untrusted CA was not refused"
fi
eq "…and nothing reached the listener" "$(syslog_lines | wc -l | tr -d ' ')" "0"

# ── the test CA added to the Team Server's roots ──
docker stop "$TS" >/dev/null
docker rm "$TS" >/dev/null
start_ts -e SSL_CERT_FILE=/tls/roots.pem
check "syslog TLS with the CA in the roots (SSL_CERT_FILE): the backlog arrives" wait_for 30 syslog_has space.init
# Events: a sign-in, a failed sign-in, a certificate, its revocation.
ctl again "$OWNER_EMAIL" "$OWNER_PASSWORD" >/dev/null
docker exec "$CLIENT" curl -s -o /dev/null -X POST -H 'Content-Type: application/json' \
  --data '{"email":"owner@checks.test","password":"wrong-password-123","totp":"000000","login":null}' \
  "$TS_URL/api/v1/auth/local"
member_id="$(api POST /api/v1/admin/members "$(jq -nc --arg p "$MEMBER_INITIAL" \
  '{login:"siem",email:"siem@checks.test",displayName:"SIEM",role:"member",initialPassword:$p}')" | jq -r '.id')"
api POST /api/v1/admin/policies "$(jq -nc --arg m "$member_id" \
  '{name:"siem",subjects:{memberIds:[$m],roles:[],idpGroups:[]},environments:["testing"],
    groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" >/dev/null
docker exec "$CLIENT" rm -rf /work/siem /work/browser-siem.json
issued="$(member_cert siem@checks.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" siem)" || die "certificate for siem"
serial="$(jq -r '.serial' <<<"$issued")"
api POST /api/v1/admin/revocations "$(jq -nc --arg s "$serial" \
  '{kind:"certificate",target:$s,reason:"siem check"}')" >/dev/null
for k in member.login member.login.failed certificate.issue certificate.revoke; do
  check "syslog: $k arrived" wait_for 30 syslog_has "$k"
done
syslog_lines >"$LOGS/siem-syslog.txt"
# Format: <PRI>1 <RFC 3339> <host> jafari-team-server - <kind> - <AuditRecord JSON>
line_of() { syslog_lines | grep " jafari-team-server - $1 - " | head -1; }
pri_of() { line_of "$1" | sed -n 's/^<\([0-9]*\)>1 .*/\1/p'; }
eq "syslog: RFC 5424 header (version 1, host from the public URL, app jafari-team-server)" \
  "$(line_of certificate.issue | awk '{print $1 ~ /^<[0-9]+>1$/, ($2 ~ /^20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]T/), $3, $4, $5, $7}')" \
  "1 1 srv-ts jafari-team-server - -"
eq "syslog: PRI facility 13; severity 6 issue, 5 revoke, 4 failed sign-in" \
  "$(pri_of certificate.issue) $(pri_of certificate.revoke) $(pri_of member.login.failed)" "110 109 108"
eq "syslog: the message is the AuditRecord JSON (seq, kind, source, hash, serial)" \
  "$(line_of certificate.issue | cut -d' ' -f8- | jq -r --arg s "$serial" \
    '"\(.seq > 0) \(.kind) \(.source) \(.hash | length) \(.details.serial == $s or .details.serial == ($s | tonumber))"')" \
  "true certificate.issue server 64 true"
seqs="$(syslog_lines | sed 's/^[^{]*//' | jq -r '.seq' | sort -n)"
eq "syslog: no seq is missing between the first and the last" \
  "$(awk 'NR>1 && $1 != prev+1 && $1 != prev {gap=1} {prev=$1} END {print gap+0}' <<<"$seqs")" "0"

# ── a listener with a certificate of another CA: refused, nothing lost ──
m="$(mark_log)"
set_siem '{"kind":"syslog","target":"srv-syslog-rogue:6514","tls":true,"token":""}'
check "syslog TLS to a certificate of the wrong CA: refused" wait_for 20 sh -c "docker logs $TS 2>&1 | tail -n +$((m + 1)) | grep -q 'SIEM export failed'"
say "the server's words: $(log_since "$m" | grep 'SIEM export failed' | head -1 | sed 's/.*SIEM export failed/SIEM export failed/' | cut -c1-220)"
eq "…the rogue listener received nothing" \
  "$(docker exec srv-syslog-rogue sh -c 'cat /var/log/remote/team.log 2>/dev/null | wc -l')" "0"
ctl again "$OWNER_EMAIL" "$OWNER_PASSWORD" >/dev/null # an event while the SIEM is "down"
before="$(syslog_lines | wc -l)"
set_siem '{"kind":"syslog","target":"srv-syslog:6514","tls":true,"token":""}'
after_fix() { [ "$(syslog_lines | wc -l)" -gt "$before" ] && syslog_lines | tail -n +"$((before + 1))" | grep ' settings.update ' >/dev/null; }
check "after the target is right again the held records arrive (nothing skipped)" wait_for 60 after_fix
seqs="$(syslog_lines | sed 's/^[^{]*//' | jq -r '.seq' | sort -n -u)"
eq "syslog: still no gap in seq" \
  "$(awk 'NR>1 && $1 != prev+1 {gap=1} {prev=$1} END {print gap+0}' <<<"$seqs")" "0"

# ── webhook over HTTPS with a bearer token ──
hook_records() { cat "$DIR/siem/hook.jsonl" 2>/dev/null || true; }
set_siem '{"kind":"webhook","target":"https://srv-hook:8443/ingest","tls":true,"token":"hook-token-of-the-check"}'
ctl again "$OWNER_EMAIL" "$OWNER_PASSWORD" >/dev/null
hook_has() { hook_records | jq -e --arg k "$1" 'select(.body.records | map(.kind) | index($k))' >/dev/null; }
check "webhook: records arrive" wait_for 30 hook_has member.login
eq "webhook: POST JSON {space, records[]}, Authorization: Bearer <token>" \
  "$(hook_records | head -1 | jq -r '"\(.path) \(.contentType) \(.authorization) \(.body.space) \(.body.records | type)"')" \
  "/ingest application/json Bearer hook-token-of-the-check checks array"
eq "webhook: a record is the AuditRecord (seq, kind, source, hash)" \
  "$(hook_records | jq -rs '[.[].body.records[]] | map(select(.kind == "member.login")) | last | "\(.seq > 0) \(.source) \(.hash | length)"')" \
  "true server 64"
cp "$DIR/siem/hook.jsonl" "$LOGS/siem-webhook.jsonl" 2>/dev/null || true
# The token is stored sealed and never shown again.
eq "webhook: the settings answer does not show the token" \
  "$(api GET /api/v1/admin/settings | jq -r '.siem.token')" ""
m="$(mark_log)"
n_before="$(hook_records | wc -l)"
set_siem '{"kind":"webhook","target":"https://srv-hook-rogue:8443/ingest","tls":true,"token":"hook-token-of-the-check"}'
check "webhook to a certificate of the wrong CA: refused" wait_for 20 sh -c "docker logs $TS 2>&1 | tail -n +$((m + 1)) | grep -q 'SIEM export failed'"
say "the server's words: $(log_since "$m" | grep 'SIEM export failed' | head -1 | sed 's/.*SIEM export failed/SIEM export failed/' | cut -c1-220)"
eq "…the rogue receiver got nothing" "$(docker exec srv-hook-rogue sh -c 'cat /out/hook.jsonl 2>/dev/null' | wc -l)" "$n_before"
set_siem 'null'
