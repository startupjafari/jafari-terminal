#!/usr/bin/env bash
# Runs inside the client container of tests/teams-e2e/server-checks (see
# lib.sh `member_cert`): a member's sign-in and certificate the way the
# Terminal does it (docs/teams/API.md §3–§4), with curl, teamctl.py and
# ssh-keygen instead of the Terminal.
#
#   member-cert.sh <email> <initial password> <new password> <name>
#   member-cert.sh --renew <name>
#
# Keeps /work/<name>/{id_ed25519,id_ed25519-cert.pub,session.json}.
set -euo pipefail
URL="${TEAMCTL_URL:?}"
NS=jafari-team-device-proof-v1

post() { # <path> <json> [bearer]
  local auth=()
  [ -z "${3:-}" ] || auth=(-H "Authorization: Bearer $3")
  curl -fsS -X POST -H 'Content-Type: application/json' "${auth[@]}" --data "$2" "$URL$1"
}

certificate() { # <dir>
  local d=$1 token sid did nonce proof
  token="$(jq -r '.token' "$d/session.json")"
  sid="$(jq -r '.id' "$d/session.json")"
  did="$(jq -r '.deviceId' "$d/session.json")"
  nonce="$(post /api/v1/certificates/nonce '{}' "$token" | jq -r '.nonce')"
  proof="$(printf '%s\n%s\n%s\n%s' "$NS" "$sid" "$did" "$nonce" |
    ssh-keygen -q -Y sign -f "$d/id_ed25519" -n "$NS")"
  post /api/v1/certificates "$(jq -nc --arg d "$did" --arg n "$nonce" --arg p "$proof" \
    '{deviceId:$d,nonce:$n,proof:$p}')" "$token" >"$d/issued.json"
  jq -r '.certificate' "$d/issued.json" >"$d/id_ed25519-cert.pub"
  jq -c '{serial,keyId,principals,validAfter,validBefore}' "$d/issued.json"
}

if [ "${1:-}" = "--renew" ]; then
  certificate "/work/$2"
  exit 0
fi

email=$1 initial=$2 new=$3 name=$4
d="/work/$name"
mkdir -p "$d"
started="$(post /api/v1/auth/login/start '{"client":"cli","clientVersion":"server-checks"}')"
python3 /e2e/teamctl.py approve "$email" "$initial" "$new" \
  "$(jq -r '.verificationUrl' <<<"$started")" "$(jq -r '.userCode' <<<"$started")" >/dev/null
for _ in $(seq 1 30); do
  answer="$(post /api/v1/auth/login/poll "$(jq -c '{pollToken}' <<<"$started")")"
  [ "$(jq -r '.status' <<<"$answer")" = approved ] && break
  sleep 1
done
[ "$(jq -r '.status' <<<"$answer")" = approved ] || { echo "login: $answer" >&2; exit 1; }
[ -f "$d/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C "$name" -f "$d/id_ed25519"
token="$(jq -r '.session.token' <<<"$answer")"
device="$(post /api/v1/devices "$(jq -nc --arg n "$name" --arg k "$(cat "$d/id_ed25519.pub")" \
  '{name:$n,platform:"linux",publicKey:$k}')" "$token")"
jq -n --argjson s "$(jq '.session' <<<"$answer")" --arg dev "$(jq -r '.id' <<<"$device")" \
  '$s + {deviceId:$dev}' >"$d/session.json"
chmod 600 "$d/session.json"
certificate "$d"
