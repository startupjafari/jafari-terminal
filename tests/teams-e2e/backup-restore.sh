#!/usr/bin/env bash
# Backup and restore of a Team Server on a clean machine (ADMIN_GUIDE §12),
# with the real image and the stock Compose file:
#
#   stand A: PostgreSQL + Team Server (deploy/team-server/docker-compose.yml)
#     -> init, the owner signs in (password change, TOTP), a server with an
#        enrolled agent; the CA public keys are written down
#     -> backup exactly as ADMIN_GUIDE §12 says (pg_dump -Fc, pg_restore --list)
#        and the server secret kept apart; the dump is searched for secrets
#     -> stand A is destroyed with its volumes
#   stand B: a new directory, new containers, new volumes, a new database
#     password; only the dump and the secret come along
#     -> restore with a WRONG secret: the server refuses to start and says why
#     -> the right secret: the same CA keys (fingerprints), the owner signs in
#        with the old password and authenticator, the audit chain verifies
#     -> certificates issued now by B are verified by a real sshd that knows
#        only A's CA public keys: a user (break-glass) certificate logs in, and
#        a host certificate is accepted by an ssh client that trusts A's host CA
#
#   tests/teams-e2e/backup-restore.sh
#
# Needs Docker with Compose v2, python3, jq, ssh, ssh-keygen. The image is
# JAFARI_TEAMS_BR_IMAGE (default jafari-team-server:backup-test), built from
# deploy/team-server/Dockerfile when missing (heavy: wrap the script in the
# machine's build lock). Ports: JAFARI_TEAMS_BR_PORT_A (18761), _PORT_B (18762),
# _SSH_PORT (22661), all on 127.0.0.1. Everything is removed on exit.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
IMAGE="${JAFARI_TEAMS_BR_IMAGE:-jafari-team-server:backup-test}"
PORT_A="${JAFARI_TEAMS_BR_PORT_A:-18761}"
PORT_B="${JAFARI_TEAMS_BR_PORT_B:-18762}"
SSH_PORT="${JAFARI_TEAMS_BR_SSH_PORT:-22661}"
SSHD_IMAGE=jafari-terminal-teams-e2e-sshd:latest
SSHD_NAME=jafari-teams-br-sshd
WORK="$(mktemp -d -t jafari-teams-br.XXXXXX)"
PASSED=0
FAILED=0

cleanup() {
  local code=$?
  set +e
  for s in a b; do
    [ -f "$WORK/$s/docker-compose.yml" ] && stand "$s" down -v --remove-orphans >/dev/null 2>&1
  done
  docker rm -f "$SSHD_NAME" >/dev/null 2>&1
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
eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', expected '$3')"; fi; }
rand() { head -c "$1" /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
wait_for() { # <seconds> <command…>
  local deadline=$((SECONDS + $1))
  shift
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 1
  done
}

# stand <a|b> <compose arguments…>: the stock Compose file in the stand's own
# directory, project jafari-teams-br-<a|b> (own containers, network, volumes).
stand() {
  local s=$1
  shift
  docker compose -p "jafari-teams-br-$s" --project-directory "$WORK/$s" \
    -f "$WORK/$s/docker-compose.yml" "$@"
}

# new_stand <a|b> <port> <server secret>: what an administrator puts on a
# clean machine: the Compose file and an .env (ADMIN_GUIDE §3.1).
new_stand() {
  local s=$1 port=$2 secret=$3 pg
  pg=$(rand 32)
  mkdir -p "$WORK/$s"
  cp "$ROOT/deploy/team-server/docker-compose.yml" "$WORK/$s/"
  (
    umask 077
    cat >"$WORK/$s/.env" <<EOF
JAFARI_TEAM_IMAGE=$IMAGE
POSTGRES_DB=jafari_team
POSTGRES_USER=jafari_team
POSTGRES_PASSWORD=$pg
JAFARI_TEAM_DATABASE_URL=postgres://jafari_team:$pg@postgres:5432/jafari_team
JAFARI_TEAM_PUBLIC_URL=http://127.0.0.1:$port
JAFARI_TEAM_LISTEN=0.0.0.0:8080
JAFARI_TEAM_BIND=127.0.0.1:$port
JAFARI_TEAM_SECRET=$secret
EOF
  )
}

set_secret() { # <a|b> <secret>
  sed -i "s|^JAFARI_TEAM_SECRET=.*|JAFARI_TEAM_SECRET=$2|" "$WORK/$1/.env"
}

ready() { curl -fsS -o /dev/null "http://127.0.0.1:$1/readyz" 2>/dev/null; }

export TEAMCTL_STATE="$WORK/browser.json"
ctl() { TEAMCTL_URL="http://127.0.0.1:$1" python3 "$HERE/teamctl.py" "${@:2}"; }
api() { ctl "$1" api "${@:2}"; }
# The CA list as it identifies keys: kind, fingerprint, public key, state.
cas() { api "$1" GET /api/v1/admin/cas | jq -c 'map({kind, fingerprint, publicKey, state}) | sort_by(.kind, .fingerprint)'; }

for t in docker python3 jq ssh ssh-keygen curl; do
  command -v "$t" >/dev/null || die "$t is required"
done
docker compose version >/dev/null || die "Docker Compose v2 is required"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "# building $IMAGE from deploy/team-server/Dockerfile…"
  docker build -q -f "$ROOT/deploy/team-server/Dockerfile" -t "$IMAGE" "$ROOT" >/dev/null
fi
docker build -q -t "$SSHD_IMAGE" "$HERE/docker" >/dev/null
echo "# image: $IMAGE ($(docker run --rm "$IMAGE" version 2>/dev/null || echo '?'))"

SECRET="$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
WRONG_SECRET="$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
OWNER=owner@br.test
OWNER_INITIAL="Initial-$(rand 16)"
OWNER_PASSWORD="Owner-$(rand 20)"

# ── 1. stand A: install, init, sign in, a server with an agent ──
new_stand a "$PORT_A" "$SECRET"
stand a up -d --quiet-pull postgres >/dev/null 2>&1 || die "stand A: PostgreSQL"
(umask 077 && stand a run --rm -T -e JAFARI_TEAM_INIT_OWNER_PASSWORD="$OWNER_INITIAL" team-server \
  init --space br --name "Backup Test" --owner-email "$OWNER" --owner-login owner \
  >"$WORK/init.txt" 2>&1) || { cat "$WORK/init.txt"; die "stand A: init"; }
pass "stand A: migrate + init (space, two CAs, owner)"
stand a up -d >/dev/null 2>&1
wait_for 60 ready "$PORT_A" || { stand a logs team-server | tail -20; die "stand A: /readyz"; }
ctl "$PORT_A" signin "$OWNER" "$OWNER_INITIAL" "$OWNER_PASSWORD" >/dev/null ||
  die "stand A: owner sign-in (password change, TOTP)"
pass "stand A: owner signed in (new password, TOTP enrolled)"

CAS_A="$(cas "$PORT_A")"
USER_CA_A="$(jq -r '.[] | select(.kind == "user") | .publicKey' <<<"$CAS_A")"
HOST_CA_A="$(jq -r '.[] | select(.kind == "host") | .publicKey' <<<"$CAS_A")"
USER_FP_A="$(jq -r '.[] | select(.kind == "user") | .fingerprint' <<<"$CAS_A")"
HOST_FP_A="$(jq -r '.[] | select(.kind == "host") | .fingerprint' <<<"$CAS_A")"
grep -qF "$USER_CA_A" "$WORK/init.txt" && grep -qF "$HOST_CA_A" "$WORK/init.txt" &&
  pass "the admin shows the CA keys that init printed" || fail "init output and the admin's CA keys differ"
# What the administrator writes down at install time: only the public keys.
printf '%s\n' "$USER_CA_A" >"$WORK/user_ca_A.pub"
printf '%s\n' "$HOST_CA_A" >"$WORK/host_ca_A.pub"

enroll_agent() { # <port> <server name> <host key file> -> agent token
  local port=$1 name=$2 key=$3 id token
  id="$(api "$port" POST /api/v1/admin/servers "$(jq -nc --arg n "$name" \
    '{name:$n,host:($n+".br.test"),port:22,environment:"testing",groupId:null,
      osUsers:[{user:"deploy",principals:["env-test"]}],notes:""}')" | jq -r '.id')"
  token="$(api "$port" POST "/api/v1/admin/servers/$id/enroll" '{}' | jq -r '.token')"
  curl -fsS -X POST -H 'Content-Type: application/json' "http://127.0.0.1:$port/api/v1/agent/enroll" \
    -d "$(jq -nc --arg t "$token" --arg n "$name" --arg k "$(cat "$key.pub")" \
      '{token:$t,hostname:$n,hostPublicKey:$k,sshdVersion:"OpenSSH_9.6",agentVersion:"1.0.0"}')" |
    jq -r '.agentToken'
}
ssh-keygen -q -t ed25519 -N '' -C web-a -f "$WORK/host_a"
AGENT_A="$(enroll_agent "$PORT_A" web-a "$WORK/host_a")"
[ -n "$AGENT_A" ] && [ "$AGENT_A" != null ] || die "stand A: agent enrolment"
pass "stand A: a server with an enrolled agent"
api "$PORT_A" GET /api/v1/admin/audit/verify | jq -e '.ok' >/dev/null &&
  pass "stand A: the audit chain verifies" || fail "stand A: audit verify"

# ── 2. backup: the dump (ADMIN_GUIDE §12) and, apart from it, the secret ──
# shellcheck disable=SC2016
stand a exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$WORK/backup.dump" ||
  die "pg_dump"
stand a exec -T postgres pg_restore --list <"$WORK/backup.dump" >/dev/null || die "the dump does not read back"
pass "backup: pg_dump -Fc ($(du -h "$WORK/backup.dump" | cut -f1)), reads back with pg_restore --list"
SECRET_COPY="$(sed -n 's/^JAFARI_TEAM_SECRET=//p' "$WORK/a/.env")"

# What the dump holds in the open: none of the secrets of this run.
stand a exec -T postgres pg_restore -f - <"$WORK/backup.dump" >"$WORK/backup.sql"
TOTP_SECRET="$(jq -r --arg e "$OWNER" '.totp[$e].secret' "$TEAMCTL_STATE")"
COOKIE_A="$(jq -r '.cookie' "$TEAMCTL_STATE")"
leaks=""
for needle in "$SECRET" "$OWNER_INITIAL" "$OWNER_PASSWORD" "$TOTP_SECRET" "$COOKIE_A" "$AGENT_A" \
  "PRIVATE KEY" "$(sed -n 2p "$WORK/host_a")"; do
  if grep -qF -- "$needle" "$WORK/backup.sql"; then leaks="$leaks ${needle:0:12}…"; fi
done
grep -q "^COPY public.cas " "$WORK/backup.sql" || die "the dump has no CA table"
eq "the dump holds no secret in the open (server secret, passwords, TOTP, tokens, private keys)" "$leaks" ""

# A change made after the backup: it must be gone after the restore.
api "$PORT_A" POST /api/v1/admin/groups '{"name":"After the backup","principal":null}' >/dev/null

# ── 3. machine A is lost ──
stand a down -v --remove-orphans >/dev/null 2>&1
rm -rf "$WORK/a"
pass "stand A destroyed with its volumes"

# ── 4. stand B on a clean machine: first with the wrong secret ──
new_stand b "$PORT_B" "$WRONG_SECRET"
stand b up -d --quiet-pull postgres >/dev/null 2>&1 || die "stand B: PostgreSQL"
# Over TCP: during its first start the image answers on the socket
# before the database exists.
wait_for 60 stand b exec -T postgres pg_isready -q -h 127.0.0.1 || die "stand B: PostgreSQL ready"
# shellcheck disable=SC2016
stand b exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' \
  <"$WORK/backup.dump" || die "pg_restore"
pass "stand B: pg_restore into a new database (new password, new volume)"
stand b up -d >/dev/null 2>&1 || true
sleep 8
if ready "$PORT_B"; then
  fail "the wrong secret: the server must not start"
else
  pass "the wrong secret: the server does not answer"
fi
WRONG_LOG="$(stand b logs --no-color team-server 2>&1 | tail -n 20)"
if grep "CA keys" <<<"$WRONG_LOG" | grep -q "wrong server secret"; then
  pass "the wrong secret: the log says why: $(grep -m1 -o 'CA keys.*' <<<"$WRONG_LOG" | cut -c1-160)"
else
  fail "the wrong secret: no clear message in the log: $WRONG_LOG"
fi

# ── 5. the right secret ──
set_secret b "$SECRET_COPY"
stand b up -d >/dev/null 2>&1
wait_for 60 ready "$PORT_B" || { stand b logs team-server | tail -20; die "stand B: /readyz with the right secret"; }
pass "stand B: the server starts with the secret kept apart from the dump"

ctl "$PORT_B" again "$OWNER" "$OWNER_PASSWORD" >/dev/null ||
  die "stand B: the owner signs in with the old password and authenticator"
pass "stand B: the owner signs in (old password, TOTP from the restored sealed secret)"
CAS_B="$(cas "$PORT_B")"
eq "stand B: the same CA keys as stand A (fingerprints, public keys, states)" "$CAS_B" "$CAS_A"
api "$PORT_B" GET /api/v1/admin/audit/verify | jq -e '.ok' >/dev/null &&
  pass "stand B: the audit chain verifies" || fail "stand B: audit verify"
eq "stand B: what was done after the backup is gone" \
  "$(api "$PORT_B" GET /api/v1/admin/groups | jq '[.[] | select(.name == "After the backup")] | length')" "0"
eq "stand B: the agent of stand A still has its token" \
  "$(curl -fsS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $AGENT_A" "http://127.0.0.1:$PORT_B/api/v1/agent/bundle")" "200"

# ── 6. new certificates from B against A's CA public keys ──
ssh-keygen -q -t ed25519 -N '' -C break-glass -f "$WORK/bg"
BG="$(api "$PORT_B" POST /api/v1/admin/break-glass "$(jq -nc --arg k "$(cat "$WORK/bg.pub")" \
  '{publicKey:$k,label:"restore-test",ttlDays:1,justification:"backup and restore test"}')")"
jq -r '.certificate' <<<"$BG" >"$WORK/bg-cert.pub"
eq "user certificate issued by B is signed by A's user CA (ssh-keygen -L)" \
  "$(ssh-keygen -L -f "$WORK/bg-cert.pub" | sed -n 's/.*Signing CA: ED25519 \(SHA256:[^ ]*\).*/\1/p')" "$USER_FP_A"
BG_PRINCIPALS="$(ssh-keygen -L -f "$WORK/bg-cert.pub" | awk '/Principals:/{f=1;next} /Critical Options:/{f=0} f{print $1}')"

ssh-keygen -q -t ed25519 -N '' -C web-b -f "$WORK/host_b"
AGENT_B="$(enroll_agent "$PORT_B" web-b "$WORK/host_b")"
curl -fsS -H "Authorization: Bearer $AGENT_B" "http://127.0.0.1:$PORT_B/api/v1/agent/bundle" |
  jq -r '.hostCertificate' >"$WORK/host_b-cert.pub"
eq "host certificate issued by B is signed by A's host CA (ssh-keygen -L)" \
  "$(ssh-keygen -L -f "$WORK/host_b-cert.pub" | sed -n 's/.*Signing CA: ED25519 \(SHA256:[^ ]*\).*/\1/p')" "$HOST_FP_A"

# A real sshd that knows nothing but A's public keys: TrustedUserCAKeys is
# A's user CA, its host key carries B's host certificate.
mkdir -p "$WORK/sshd"
cp "$WORK/user_ca_A.pub" "$WORK/sshd/user_ca.pub"
cp "$WORK/host_b" "$WORK/sshd/host_key"
cp "$WORK/host_b-cert.pub" "$WORK/sshd/host_key-cert.pub"
printf '%s\n' "$BG_PRINCIPALS" >"$WORK/sshd/principals"
cat >"$WORK/sshd/sshd_config" <<EOF
Port 22
HostKey /etc/br/host_key
HostCertificate /etc/br/host_key-cert.pub
TrustedUserCAKeys /etc/br/user_ca.pub
AuthorizedPrincipalsFile /etc/br/principals
AuthorizedKeysFile none
PasswordAuthentication no
KbdInteractiveAuthentication no
PidFile /run/sshd.pid
EOF
chmod 600 "$WORK/sshd/host_key"
docker rm -f "$SSHD_NAME" >/dev/null 2>&1 || true
docker run -d --name "$SSHD_NAME" -p "127.0.0.1:$SSH_PORT:22" -v "$WORK/sshd:/in:ro" "$SSHD_IMAGE" \
  sh -c 'mkdir -p /etc/br /run/sshd && cp /in/* /etc/br/ && chown root:root /etc/br/* &&
    chmod 600 /etc/br/host_key && chmod 644 /etc/br/principals /etc/br/user_ca.pub &&
    /usr/sbin/sshd -t -f /etc/br/sshd_config && exec /usr/sbin/sshd -D -e -f /etc/br/sshd_config' >/dev/null
# The published port accepts connections before sshd listens: wait for sshd.
wait_for 30 sh -c "docker logs $SSHD_NAME 2>&1 | grep -q 'Server listening'" || { docker logs "$SSHD_NAME"; die "sshd"; }
printf '@cert-authority web-b.br.test %s\n' "$HOST_CA_A" >"$WORK/known_hosts"
SSH_OUT="$(ssh -F /dev/null -p "$SSH_PORT" -i "$WORK/bg" -o CertificateFile="$WORK/bg-cert.pub" \
  -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$WORK/known_hosts" -o HostKeyAlias=web-b.br.test -o LogLevel=ERROR \
  -o ConnectTimeout=10 deploy@127.0.0.1 'echo restored-ok' 2>&1)" || true
eq "real sshd trusting only A's CAs: B's user certificate logs in, B's host certificate is accepted" \
  "$SSH_OUT" "restored-ok"
if [ "$SSH_OUT" != restored-ok ]; then
  docker logs "$SSHD_NAME" 2>&1 | tail -n 10
  ssh-keygen -L -f "$WORK/bg-cert.pub"
  ssh-keygen -L -f "$WORK/host_b-cert.pub"
fi
