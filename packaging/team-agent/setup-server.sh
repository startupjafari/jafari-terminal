#!/bin/sh
# Installs jafari-team-agent on this Linux server and connects it to the Team
# Server this bundle was made for (team.env next to this file). Packed into
# dist/jafari-team-agent.tar.gz by `deploy.sh server install|update|files`
# (deploy/single-host/README.md); run as root from the unpacked bundle:
#
#   tar xzf jafari-team-agent.tar.gz
#   sudo sh jafari-team-agent/setup-server.sh <<'JAFARI_TEAM_ENROLL_TOKEN'
#   jte_…                                   ← the command from the web admin
#   JAFARI_TEAM_ENROLL_TOKEN
#
# Without a here-document it asks for the token (not shown). On a server that is
# already connected it only replaces the agent binary (an upgrade) and needs no token.
# Other options go to install.sh as they are, e.g. --add-include (README).
#
# Before installing it makes sure that this server finds the Team Server by name
# (a line in /etc/hosts while there is no DNS record) and that its clock agrees
# with the Team Server's: certificates are short and a wrong clock refuses them.
set -eu

DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$DIR/team.env"

say() { printf '%s\n' "jafari-team setup: $*"; }
die() { printf '%s\n' "jafari-team setup: error: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"

# ── the name ──
resolved=$(getent hosts "$TEAM_NAME" | awk '{print $1; exit}' || true)
if [ "$resolved" != "$TEAM_IP" ]; then
    if [ -n "$resolved" ] && ! grep -q "# jafari-team\$" /etc/hosts; then
        die "$TEAM_NAME resolves to $resolved, not to $TEAM_IP (DNS?). Fix that first."
    fi
    # Rewritten in place, not replaced: /etc/hosts may be a mount (containers).
    if grep -q '# jafari-team$' /etc/hosts; then
        kept=$(grep -v '# jafari-team$' /etc/hosts)
        printf '%s\n' "$kept" >/etc/hosts
    fi
    printf '%s %s  # jafari-team\n' "$TEAM_IP" "$TEAM_NAME" >>/etc/hosts
    say "added '$TEAM_IP $TEAM_NAME' to /etc/hosts"
fi

# ── reachability and clock, against the Team Server itself ──
if command -v curl >/dev/null 2>&1; then
    headers=$(curl -sS -I --max-time 10 --cacert "$DIR/team-ca.pem" "$TEAM_URL/healthz" 2>&1) ||
        die "cannot reach $TEAM_URL over HTTPS (port $TEAM_HTTPS_PORT open from here?): $headers"
    remote=$(printf '%s\n' "$headers" | awk -F': ' 'tolower($1)=="date"{print $2}' | tr -d '\r')
    if [ -n "$remote" ]; then
        skew=$(( $(date -u +%s) - $(date -u -d "$remote" +%s) ))
        abs=${skew#-}
        if [ "$abs" -gt 30 ]; then
            die "this server's clock differs from the Team Server's by $skew s (more than 30). Fix NTP: timedatectl"
        fi
        say "Team Server reachable, clock difference ${skew} s"
    fi
else
    say "no curl here: not checking the connection and the clock beforehand"
fi

# ── the agent ──
# The token (if any) stays on standard input: install.sh reads it from there
# only when this server is not connected yet.
exec sh "$DIR/install.sh" --server "$TEAM_URL" --token-stdin \
    --binary "$DIR/jafari-team-agent" --ca-file "$DIR/team-ca.pem" "$@"
