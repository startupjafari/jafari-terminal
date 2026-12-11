#!/usr/bin/env bash
# Sign-in through Keycloak over OIDC (ADMIN_GUIDE §6, §6.2; release
# checklist item 40).
#
# Keycloak 26 with HTTPS (a certificate of the test CA) is configured step by
# step as §6.2 says, through its admin CLI (kcadm.sh): realm, client with
# client authentication and the standard flow only, the redirect URI, PKCE
# S256, a Group Membership mapper on the client's dedicated scope (claim
# `groups`, full path off, in the ID token). The owner then saves the
# issuer, client id and secret in the Team Server's settings (§6 table).
#
# Then, through Keycloak:
#   - the web admin: alice (invited by the owner as an administrator, group
#     devops) signs in; her IdP groups arrive; she can use the admin API;
#   - the Terminal: bob (not invited, auto-provisioned as a member, group
#     interns) signs in with the Terminal's own team client (jafari-core
#     example `team_e2e`, the same code as Desktop and CLI); the browser part
#     goes through the IdP from the page the client opened; a policy on the
#     IdP group `interns` then gives him a certificate.
#
#   tests/teams-e2e/server-checks/oidc.sh
source "$(dirname "$0")/lib.sh"
KC=srv-kc
ISSUER="https://$KC:8443/realms/corp"

finish() {
  local code=$?
  set +e
  [ -n "${CLIENT_PID:-}" ] && kill "$CLIENT_PID" 2>/dev/null
  [ -n "${JAFARI_CHECKS_KEEP:-}" ] || cleanup_all
  summary || code=1
  exit "$code"
}
trap finish EXIT

ensure_server_image
ensure_tls
TEAM_E2E="$TARGET/debug/examples/team_e2e"
if [ ! -x "$TEAM_E2E" ] || [ -n "${JAFARI_CHECKS_REBUILD:-}" ]; then
  say "building the Terminal's team client (jafari-core example team_e2e, debug)"
  (cd "$ROOT" && heavy cargo build --quiet -p jafari-core --example team_e2e)
fi
start_client
mkdir -p "$DIR/client/bin"
install -m 0755 "$TEAM_E2E" "$DIR/client/bin/team_e2e"
start_pg
# The IdP's certificate is from the test CA: the Team Server must trust it.
start_ts -e SSL_CERT_FILE=/tls/roots.pem
owner_signin

# ── Keycloak with HTTPS ──
docker rm -f "$KC" >/dev/null 2>&1 || true
docker run -d --name "$KC" --network "$NET" -v "$DIR/tls:/tls:ro" \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin-of-the-check \
  quay.io/keycloak/keycloak:26.0 start-dev --https-port=8443 \
  --https-certificate-file=/tls/srv-kc.pem --https-certificate-key-file=/tls/srv-kc.key \
  --hostname="https://$KC:8443" >/dev/null
kc_up() { docker exec "$CLIENT" curl -fsS "https://$KC:8443/realms/master/.well-known/openid-configuration"; }
wait_for 180 kc_up || { docker logs "$KC" 2>&1 | tail -20; die "Keycloak did not start"; }
say "Keycloak $(docker exec "$KC" /opt/keycloak/bin/kc.sh --version 2>/dev/null | sed -n 's/^Keycloak //p' | head -1)"
kcadm() { docker exec "$KC" /opt/keycloak/bin/kcadm.sh "$@" 2>>"$LOGS/oidc-kcadm.log"; }
kcadm config credentials --server http://localhost:8080 --realm master --user admin \
  --password admin-of-the-check >/dev/null 2>&1 || die "kcadm login"

# A realm with two people (the company's IdP in real life).
kcadm create realms -s realm=corp -s enabled=true >/dev/null
for g in devops interns; do kcadm create groups -r corp -s name="$g" >/dev/null; done
person() { # <user> <group>
  local id
  kcadm create users -r corp -s username="$1" -s email="$1@corp.test" -s emailVerified=true \
    -s firstName="${1^}" -s lastName=Checks -s enabled=true >/dev/null
  kcadm set-password -r corp --username "$1" --new-password "pw-$1-2026" >/dev/null
  id="$(kcadm get users -r corp -q username="$1" --fields id | jq -r '.[0].id')"
  kcadm update "users/$id/groups/$(kcadm get groups -r corp -q search="$2" --fields id | jq -r '.[0].id')" \
    -r corp -s realm=corp -s userId="$id" -s groupId=x -n >/dev/null
}
person alice devops
person bob interns

# §6.2 steps 1–5: the client.
kcadm create clients -r corp -s clientId=jafari-team-server -s protocol=openid-connect \
  -s publicClient=false -s standardFlowEnabled=true -s implicitFlowEnabled=false \
  -s directAccessGrantsEnabled=false -s serviceAccountsEnabled=false \
  -s "redirectUris=[\"$TS_URL/auth/oidc/callback\"]" -s 'webOrigins=[]' \
  -s 'attributes."pkce.code.challenge.method"=S256' >/dev/null
CID="$(kcadm get clients -r corp -q clientId=jafari-team-server --fields id | jq -r '.[0].id')"
SECRET="$(kcadm get "clients/$CID/client-secret" -r corp | jq -r '.value')"
# Step 6: Group Membership mapper on the client's dedicated scope (its own mappers).
kcadm create "clients/$CID/protocol-mappers/models" -r corp -s name=groups \
  -s protocol=openid-connect -s protocolMapper=oidc-group-membership-mapper \
  -s 'config."claim.name"=groups' -s 'config."full.path"=false' \
  -s 'config."id.token.claim"=true' -s 'config."access.token.claim"=false' \
  -s 'config."userinfo.token.claim"=false' >/dev/null
[ -n "$SECRET" ] && [ "$SECRET" != null ] || die "Keycloak client secret"
pass "Keycloak configured as §6.2 says (client, PKCE S256, groups mapper on the dedicated scope)"

# ── the Team Server's settings (§6 table) ──
set_oidc() { # <issuer>
  local settings
  settings="$(api GET /api/v1/admin/settings | jq --arg i "$1" --arg s "$SECRET" \
    '.oidc = {issuer:$i, clientId:"jafari-team-server", clientSecret:$s, groupsClaim:"groups", autoProvision:true}')"
  ctl raw PUT /api/v1/admin/settings "$settings" --cookie --header 'x-csrf-token:@csrf'
}
eq "an http:// issuer that is not loopback is refused (§6: the issuer must be https)" \
  "$(set_oidc "http://$KC:8080/realms/corp" | head -1)" "400"
eq "the owner saves issuer, client id, secret, groups claim, auto-provision" \
  "$(set_oidc "$ISSUER" | head -1)" "200"
eq "the secret is not shown back" "$(api GET /api/v1/admin/settings | jq -r '.oidc.clientSecret')" ""
eq "meta: OIDC enabled" "$(docker exec "$CLIENT" curl -fsS "$TS_URL/api/v1/meta" | jq -r '.oidcEnabled')" "true"

# ── the web admin through the IdP ──
ALICE_ID="$(api POST /api/v1/admin/members "$(jq -nc --arg p "$MEMBER_INITIAL" \
  '{login:"alice",email:"alice@corp.test",displayName:"Alice",role:"admin",initialPassword:$p}')" | jq -r '.id')"
browser() { docker exec "$CLIENT" python3 /e2e/server-checks/oidc_browser.py "$@"; }
WEB="$(browser web "$TS_URL" alice pw-alice-2026)" || die "alice: web sign-in through Keycloak"
pass "web admin: alice signs in through Keycloak (authorization code + PKCE, callback, session cookie)"
eq "web admin: the invited account is linked, role admin, IdP groups [devops]" \
  "$(jq -r '"\(.me.member.id == "'"$ALICE_ID"'") \(.me.member.role) \(.me.member.idpGroups | join(","))"' <<<"$WEB")" \
  "true admin devops"
eq "web admin: she can use the admin API (GET /api/v1/admin/members)" "$(jq -r '.adminMembers' <<<"$WEB")" "200"
eq "audit: member.login with method oidc" \
  "$(api GET "/api/v1/admin/audit?limit=20&kind=member.login&memberId=$ALICE_ID" | jq -r '.items[0].details.method')" "oidc"

# ── the Terminal through the IdP ──
api POST /api/v1/admin/servers "$(jq -nc '{name:"web-1",host:"web-1.corp.test",port:22,environment:"development",
  groupId:null,osUsers:[{user:"deploy",principals:["env-dev"]}],notes:""}')" >/dev/null
api POST /api/v1/admin/policies "$(jq -nc '{name:"interns on dev",subjects:{memberIds:[],roles:[],idpGroups:["interns"]},
  environments:["development"],groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
  sourceAddresses:[],enabled:true}')" >/dev/null
coproc CLIENT_P { exec docker exec -i -e RUST_LOG=warn "$CLIENT" /work/bin/team_e2e /work/oidc-terminal "$TS_URL" 2>>"$LOGS/oidc-team_e2e.log"; }
CLIENT_PID=$CLIENT_P_PID
read_event() { # <event> <timeout> → $ANSWER
  local line
  ANSWER=""
  while IFS= read -r -t "$2" line <&"${CLIENT_P[0]}"; do
    if [ "$(jq -r '.event' <<<"$line" 2>/dev/null)" = "$1" ]; then ANSWER=$line; return 0; fi
  done
  return 1
}
read_event ready 30 || die "the Terminal client did not start"
echo login >&"${CLIENT_P[1]}"
read_event login 30 || die "Terminal: login start"
VURL="$(jq -r '.verificationUrl' <<<"$ANSWER")"
CODE="$(jq -r '.userCode' <<<"$ANSWER")"
browser approve "$TS_URL" bob pw-bob-2026 "$VURL" "$CODE" >/dev/null || die "bob: approving through Keycloak"
pass "Terminal: the page it opened → «single sign-on» → Keycloak → code entered → approved"
read_event signedIn 60 || die "Terminal: sign-in did not finish"
eq "Terminal: signed in as bob (auto-provisioned member)" \
  "$(jq -r '"\(.ok) \(.status.state) \(.status.member.login) \(.status.member.role)"' <<<"$ANSWER")" \
  "true signedIn bob member"
eq "Terminal: bob's IdP group interns gives him a certificate (env-dev)" \
  "$(jq -r '.status.certificate.principals // [] | join(",")' <<<"$ANSWER")" "env-dev"
echo servers >&"${CLIENT_P[1]}"
read_event servers 30 || true
eq "Terminal: bob's catalog has the server the group policy allows" \
  "$(jq -r '.servers | map(.name) | join(",")' <<<"$ANSWER")" "web-1"
BOB="$(api GET /api/v1/admin/members | jq -c '.[] | select(.login == "bob")')"
eq "bob in the admin: created by auto-provision, groups [interns]" \
  "$(jq -r '"\(.role) \(.idpGroups | join(","))"' <<<"$BOB")" "member interns"
eq "audit: bob's member.create by oidc auto-provision" \
  "$(api GET "/api/v1/admin/audit?limit=20&kind=member.create&memberId=$(jq -r '.id' <<<"$BOB")" | jq -r '.items[0].details.by')" \
  "oidc auto-provision"
echo quit >&"${CLIENT_P[1]}"
wait "$CLIENT_PID" 2>/dev/null || true
CLIENT_PID=""

# ── a person the IdP does not know, and a disabled one ──
api PATCH "/api/v1/admin/members/$(jq -r '.id' <<<"$BOB")" '{"active":false}' >/dev/null
if browser web "$TS_URL" bob pw-bob-2026 >/dev/null 2>"$LOGS/oidc-disabled.txt"; then
  fail "a member disabled in the Team Server still signs in through the IdP"
else
  pass "a member disabled in the Team Server cannot sign in through the IdP"
fi
