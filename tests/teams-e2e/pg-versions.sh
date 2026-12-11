#!/usr/bin/env bash
# The jafari-team-server test suite against each PostgreSQL major version in
# turn (docs/teams/OPEN_DETAILS.md D-01): a throw-away postgres:<v>-alpine
# container per version, JAFARI_TEAM_TEST_DATABASE_URL pointing at it, the
# whole `cargo test -p jafari-team-server` run (the PostgreSQL tests create
# and drop their own databases).
#
#   tests/teams-e2e/pg-versions.sh [versions…]      default: 13 14 15 16 17 18
#
# Environment: CARGO_TARGET_DIR as usual; JAFARI_TEAMS_PG_PORT (55499).
# Prints one line per version and exits 1 if any version failed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${JAFARI_TEAMS_PG_PORT:-55499}"
NAME=jafari-teams-pg-versions
VERSIONS=("$@")
[ ${#VERSIONS[@]} -gt 0 ] || VERSIONS=(13 14 15 16 17 18)
LOGS="$(mktemp -d -t jafari-teams-pg.XXXXXX)"
trap 'docker rm -f -v "$NAME" >/dev/null 2>&1' EXIT

(cd "$ROOT" && cargo test -p jafari-team-server --locked --no-run -q) || exit 1
failed=0
for v in "${VERSIONS[@]}"; do
  docker rm -f -v "$NAME" >/dev/null 2>&1
  if ! docker run -d --name "$NAME" -p "127.0.0.1:$PORT:5432" -e POSTGRES_PASSWORD=test \
    "postgres:$v-alpine" >/dev/null 2>"$LOGS/pg-$v.err"; then
    echo "PostgreSQL $v: no image ($(tr '\n' ' ' <"$LOGS/pg-$v.err" | cut -c1-120))"
    failed=1
    continue
  fi
  for _ in $(seq 1 60); do
    docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres && break
    sleep 1
  done
  server="$(docker exec "$NAME" postgres --version)"
  log="$LOGS/pg-$v.log"
  if (cd "$ROOT" && JAFARI_TEAM_TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:$PORT/postgres" \
    cargo test -p jafari-team-server --locked --no-fail-fast -- --nocapture) >"$log" 2>&1; then
    result=ok
  else
    result=FAILED
    failed=1
  fi
  summary="$(grep -E '^test result:' "$log" | head -1)"
  skipped="$(grep -c 'skipped: set JAFARI_TEAM_TEST_DATABASE_URL' "$log")"
  echo "PostgreSQL $v ($server): $result — $summary; PostgreSQL tests skipped: $skipped"
  if [ "$result" = FAILED ]; then
    grep -E '^test .* FAILED$|panicked at|error returned from database' "$log" | head -20 | sed 's/^/    /'
    echo "    full log: $log"
  fi
done
[ "$failed" -ne 0 ] || rm -rf "$LOGS"
exit "$failed"
