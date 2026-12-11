#!/usr/bin/env bash
# Two installs without the usual helpers (release checklist item 46).
#
# A. «Установка без интернета» (ADMIN_GUIDE §15 → §3.1): the image and
#    postgres:17-bookworm are `docker save`d into one archive with its
#    checksum; a Docker engine with no network at all (docker:dind started
#    with --network none) checks the sum, loads the archive and brings the
#    Compose stack of deploy/team-server up exactly as §3.1 says: .env from
#    .env.example, `up -d postgres`, `run --rm team-server init`, `up -d`,
#    `ps` → healthy.
# B. «Вручную, без агента» (ADMIN_GUIDE §9.2) on a clean Debian 12 with
#    systemd and OpenSSH: the steps as written, then a member's certificate
#    login; the revocation list from `GET …/servers/{id}/prepare` (D-20,
#    phase 3) then refuses the revoked certificate.
#
#   tests/teams-e2e/server-checks/offline.sh [A] [B]
source "$(dirname "$0")/lib.sh"
PARTS=("$@")
[ ${#PARTS[@]} -gt 0 ] || PARTS=(A B)
DIND=srv-dind
M=srv-manual

finish() {
  local code=$?
  set +e
  [ -n "${JAFARI_CHECKS_KEEP:-}" ] || cleanup_all
  summary || code=1
  exit "$code"
}
trap finish EXIT
ensure_server_image

part_a() {
  say "── A. without internet (§15, then §3.1) ──"
  local out="$DIR/offline" version=1.0.0 tag="jafari-team-server:1.0.0"
  mkdir -p "$out"
  rm -f "$out"/jafari-team-*
  # §15 step 1, on "the machine with internet". The image of this checkout
  # is saved under the tag the guide uses (a tag inside the archive only).
  docker tag "$IMAGE" "srv-offline/$tag"
  (cd "$out" && docker save "srv-offline/$tag" postgres:17-bookworm | gzip >"jafari-team-$version.tar.gz" &&
    sha256sum "jafari-team-$version.tar.gz" >"jafari-team-$version.tar.gz.sha256")
  docker rmi "srv-offline/$tag" >/dev/null
  say "archive: $(du -h "$out/jafari-team-$version.tar.gz" | cut -f1)"

  docker rm -f -v "$DIND" >/dev/null 2>&1 || true
  docker run -d --name "$DIND" --privileged --network none -e DOCKER_TLS_CERTDIR= \
    -v "$out:/media/usb:ro" -v "$ROOT/deploy/team-server:/media/repo/deploy/team-server:ro" \
    docker:29-dind >/dev/null
  wait_for 60 docker exec "$DIND" docker info || die "the offline Docker engine did not start"
  in_d() { docker exec -w /root "$DIND" sh -euc "$1"; }
  eq "the machine has no network: no default route" "$(in_d 'ip route | grep -c default || true')" "0"
  check "…and nothing outside answers (registry, GitHub)" sh -c "! docker exec $DIND sh -c 'wget -q -T 5 -O /dev/null https://registry-1.docker.io/v2/ || wget -q -T 5 -O /dev/null https://github.com'"
  say "offline engine: $(in_d 'docker version --format "{{.Server.Version}}"; docker compose version --short' | tr '\n' ' ')"

  # §15 step 2.
  in_d "cp /media/usb/jafari-team-$version.tar.gz* . && sha256sum -c jafari-team-$version.tar.gz.sha256" \
    >"$LOGS/offline-sha.log" 2>&1 && pass "§15: sha256sum -c" || fail "§15: sha256sum -c"
  in_d "docker load < jafari-team-$version.tar.gz && docker tag srv-offline/$tag $tag && docker rmi srv-offline/$tag" \
    >"$LOGS/offline-load.log" 2>&1 || die "§15: docker load"
  pass "§15: docker load (the Team Server image and postgres:17-bookworm)"

  # §3.1 as written, in a copy of deploy/team-server (the clone on that machine).
  in_d 'mkdir -p jafari-terminal/deploy && cp -r /media/repo/deploy/team-server jafari-terminal/deploy/'
  in_d 'cd jafari-terminal/deploy/team-server && cp .env.example .env && chmod 600 .env' ||
    die "§3.1: cp .env.example .env"
  local pw secret
  pw="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
  secret="$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
  # Fill .env (§3.1 table). Plain http on loopback: there is no proxy in this check.
  in_d "cd jafari-terminal/deploy/team-server
    set_var() { sed -i \"s|^\$1=.*|\$1=\$2|\" .env; }
    set_var JAFARI_TEAM_IMAGE '$tag'
    set_var POSTGRES_PASSWORD '$pw'
    set_var JAFARI_TEAM_DATABASE_URL 'postgres://jafari_team:$pw@postgres:5432/jafari_team'
    set_var JAFARI_TEAM_PUBLIC_URL 'http://127.0.0.1:8080'
    set_var JAFARI_TEAM_SECRET '$secret'"
  if in_d 'cd jafari-terminal/deploy/team-server && docker compose up -d postgres' >"$LOGS/offline-compose.log" 2>&1; then
    pass "§3.1: docker compose up -d postgres"
  else
    cat "$LOGS/offline-compose.log"
    die "§3.1: docker compose up -d postgres"
  fi
  if in_d 'cd jafari-terminal/deploy/team-server && docker compose run --rm team-server init \
      --space acme --name "Acme" --owner-email admin@example.com' >"$LOGS/offline-init.log" 2>&1; then
    pass "§3.1: docker compose run --rm team-server init"
  else
    cat "$LOGS/offline-init.log"
    die "§3.1: init"
  fi
  in_d 'cd jafari-terminal/deploy/team-server && docker compose up -d' >>"$LOGS/offline-compose.log" 2>&1 ||
    { cat "$LOGS/offline-compose.log"; die "§3.1: docker compose up -d"; }
  pass "§3.1: docker compose up -d (migrate, then team-server)"
  healthy() { in_d 'cd jafari-terminal/deploy/team-server && docker compose ps --format "{{.Service}} {{.Health}}"' | grep '^team-server healthy$' >/dev/null; }
  check "§3.1: docker compose ps → team-server healthy" wait_for 120 healthy
  in_d 'cd jafari-terminal/deploy/team-server && docker compose ps -a' >"$LOGS/offline-ps.txt" 2>&1 || true
  eq "the migrate service ran once and exited 0" \
    "$(in_d 'cd jafari-terminal/deploy/team-server && docker compose ps -a --format "{{.Service}} {{.State}} {{.ExitCode}}"' | grep '^migrate ')" \
    "migrate exited 0"
  eq "the server answers on 127.0.0.1:8080: readyz, meta" \
    "$(in_d 'wget -q -O /dev/null http://127.0.0.1:8080/readyz && echo ok; wget -q -O - http://127.0.0.1:8080/api/v1/meta' | tr '\n' ' ' | sed 's/{.*"space":"\([^"]*\)".*/\1/')" "ok acme"
  eq "a sign-in can be started (the database takes writes)" \
    "$(in_d "wget -q -O - --header 'Content-Type: application/json' --post-data '{\"client\":\"cli\",\"clientVersion\":\"offline\"}' http://127.0.0.1:8080/api/v1/auth/login/start" | jq -r '.userCode | length > 0')" "true"
  check "the published port is on loopback only" sh -c "docker exec $DIND sh -c \"cd /root/jafari-terminal/deploy/team-server && docker compose port team-server 8080\" | grep -q '^127.0.0.1:8080$'"
  eq "no container of the stack tried to pull anything" "$(grep -ci 'pull' "$LOGS/offline-compose.log" || true)" "0"
}

part_b() {
  say "── B. a server prepared by hand (§9.2) ──"
  start_client
  start_pg
  start_ts
  owner_signin
  local img
  img="$(fixture_image debian12-systemd)"
  docker rm -f -v "$M" >/dev/null 2>&1 || true
  docker run -d --name "$M" --hostname "$M" --network "$NET" --privileged --cgroupns=private \
    --tmpfs /run --tmpfs /run/lock "$img" >/dev/null
  wait_for 60 sh -c "docker exec $M systemctl is-system-running 2>/dev/null | grep -Eq 'running|degraded'" ||
    die "systemd did not come up"
  in_m() { docker exec -w /root "$M" bash -euc "$1"; }
  say "$(in_m 'grep PRETTY /etc/os-release; ssh -V 2>&1' | tr '\n' ' ')"
  local server_id member_id
  server_id="$(api POST /api/v1/admin/servers "$(jq -nc --arg h "$M" '{name:$h,host:$h,port:22,environment:"production",
    groupId:null,osUsers:[{user:"deploy",principals:["env-prod"]}],notes:"prepared by hand"}')" | jq -r '.id')"
  member_id="$(api POST /api/v1/admin/members "$(jq -nc --arg p "$MEMBER_INITIAL" \
    '{login:"carol",email:"carol@checks.test",displayName:"Carol",role:"member",initialPassword:$p}')" | jq -r '.id')"
  api POST /api/v1/admin/policies "$(jq -nc --arg m "$member_id" '{name:"prod",subjects:{memberIds:[$m],roles:[],idpGroups:[]},
    environments:["production"],groupIds:[],ttlSecs:900,permitPortForwarding:false,permitAgentForwarding:false,
    sourceAddresses:[],enabled:true}')" >/dev/null

  # Step 1: the user CA's public key from GET /api/v1/admin/cas.
  api GET /api/v1/admin/cas | jq -r '.[] | select(.kind == "user" and .active) | .publicKey' >"$DIR/user_ca.pub"
  docker cp "$DIR/user_ca.pub" "$M:/root/user_ca.pub" >/dev/null
  # Steps 1–4 as written.
  in_m 'install -d -m 0755 /etc/ssh/jafari-team/principals
    install -m 0644 user_ca.pub /etc/ssh/jafari-team/user_ca.pub
    echo "env-prod" > /etc/ssh/jafari-team/principals/deploy
    chmod 0644 /etc/ssh/jafari-team/principals/deploy
    touch /etc/ssh/jafari-team/revoked.krl && chmod 0644 /etc/ssh/jafari-team/revoked.krl
    cat >/etc/ssh/sshd_config.d/50-jafari-team.conf <<EOF
TrustedUserCAKeys /etc/ssh/jafari-team/user_ca.pub
AuthorizedPrincipalsFile /etc/ssh/jafari-team/principals/%u
RevokedKeys /etc/ssh/jafari-team/revoked.krl
LogLevel VERBOSE
EOF' || die "§9.2 steps 1–4"
  pass "§9.2 steps 1–4 as written (CA key, principals, empty KRL, four sshd lines in sshd_config.d)"
  # Step 6 as written: on Debian the unit is ssh, but sshd is its alias.
  if in_m 'sshd -t && systemctl reload sshd' >"$LOGS/manual-reload.log" 2>&1; then
    pass "§9.2 step 6: sshd -t && systemctl reload sshd (Debian: sshd is an alias of ssh.service)"
  else
    cat "$LOGS/manual-reload.log"
    fail "§9.2 step 6: systemctl reload sshd"
    in_m 'systemctl reload ssh'
  fi
  docker exec "$CLIENT" rm -rf /work/carol /work/browser-carol.json
  issued="$(member_cert carol@checks.test "$MEMBER_INITIAL" "$MEMBER_PASSWORD" carol)" || die "carol's certificate"
  manual_ssh() {
    docker exec "$CLIENT" ssh -F /dev/null -i /work/carol/id_ed25519 -o CertificateFile=/work/carol/id_ed25519-cert.pub \
      -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=/work/known_hosts_manual \
      -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o LogLevel=ERROR "deploy@$M" "$@"
  }
  eq "a member's certificate login works on the server prepared by hand" "$(manual_ssh id -un 2>&1)" "deploy"
  check "sshd logged the certificate id (LogLevel VERBOSE)" \
    sh -c "docker exec $M journalctl -u ssh --no-pager | grep -q 'ID carol@$SPACE/carol/'"
  # Revocation: nothing reaches this server by itself …
  api POST /api/v1/admin/revocations "$(jq -nc --arg s "$(jq -r '.serial' <<<"$issued")" \
    '{kind:"certificate",target:$s,reason:"manual check"}')" >/dev/null
  eq "after revocation in the Team Server, this server still accepts it (no agent: §9.2)" "$(manual_ssh id -un 2>&1)" "deploy"
  # … until the administrator puts the list from GET …/prepare in place.
  api GET "/api/v1/admin/servers/$server_id/prepare" | jq -r '.krl' | base64 -d >"$DIR/revoked.krl"
  docker cp "$DIR/revoked.krl" "$M:/etc/ssh/jafari-team/revoked.krl" >/dev/null
  in_m 'chmod 0644 /etc/ssh/jafari-team/revoked.krl && sshd -t && systemctl reload sshd'
  check "with the KRL from GET …/servers/{id}/prepare in place, the revoked certificate is refused" \
    sh -c "! docker exec $CLIENT ssh -F /dev/null -i /work/carol/id_ed25519 -o CertificateFile=/work/carol/id_ed25519-cert.pub \
      -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=/work/known_hosts_manual \
      -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 deploy@$M true"
}

for p in "${PARTS[@]}"; do "part_${p,,}"; done
