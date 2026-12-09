#!/bin/sh
# Installs and enrols jafari-team-agent on a target Linux server.
#
# Run as root. Optional: the default `install_command` calls `enroll` directly.
# It is idempotent: running it again upgrades the binary, keeps an existing
# enrolment (unless --force) and leaves the service running.
#
#   install.sh --server https://team.example --token <one-time token> \
#              [--binary ./jafari-team-agent | --download-url URL --sha256 HEX] \
#              [--ca-file team-ca.pem] [--add-include] [--force] [--no-start]
#
#   --binary PATH        agent binary to install (default: one already at
#                        /usr/bin/jafari-team-agent, e.g. from the deb/rpm)
#   --download-url URL   fetch the binary with curl or wget instead; --sha256
#                        is then required and checked before anything runs
#   --ca-file PEM        the Team Server's private CA (pinned; not needed for
#                        a publicly trusted certificate)
#   --add-include        if /etc/ssh/sshd_config lacks the Include of
#                        sshd_config.d, add it (with a backup, checked by
#                        `sshd -t`). Without this flag the script only says
#                        what is missing: it never edits sshd_config silently.
#   --force              enrol again even if this server is already enrolled
#   --no-start           install and enrol, do not start the service
#
# The enrolment token may also come from the JAFARI_TEAM_ENROLL_TOKEN
# environment variable or --token-file, which keeps it out of `ps`.
set -eu

BIN=/usr/bin/jafari-team-agent
UNIT=/etc/systemd/system/jafari-team-agent.service
PACKAGED_UNIT=/usr/lib/systemd/system/jafari-team-agent.service
SSHD_CONFIG=/etc/ssh/sshd_config
INCLUDE_LINE='Include /etc/ssh/sshd_config.d/*.conf'

SERVER="" TOKEN="${JAFARI_TEAM_ENROLL_TOKEN:-}" TOKEN_FILE="" BINARY="" URL="" SHA256=""
CA_FILE="" ADD_INCLUDE=0 FORCE=0 START=1

say() { printf '%s\n' "jafari-team-agent install: $*"; }
die() { printf '%s\n' "jafari-team-agent install: error: $*" >&2; exit 1; }
need_value() { [ $# -ge 2 ] || die "$1 needs a value"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --server) need_value "$@"; SERVER=$2; shift 2 ;;
        --token) need_value "$@"; TOKEN=$2; shift 2 ;;
        --token-file) need_value "$@"; TOKEN_FILE=$2; shift 2 ;;
        --binary) need_value "$@"; BINARY=$2; shift 2 ;;
        --download-url) need_value "$@"; URL=$2; shift 2 ;;
        --sha256) need_value "$@"; SHA256=$2; shift 2 ;;
        --ca-file) need_value "$@"; CA_FILE=$2; shift 2 ;;
        --add-include) ADD_INCLUDE=1; shift ;;
        --force) FORCE=1; shift ;;
        --no-start) START=0; shift ;;
        -h | --help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "unknown option $1" ;;
    esac
done

# ── preconditions ──
[ "$(uname -s)" = Linux ] || die "only Linux servers are supported"
[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
[ -n "$SERVER" ] || die "--server https://<team server> is required"
[ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 ||
    die "systemd is required (the agent runs as a systemd service)"

SSHD=""
for candidate in /usr/sbin/sshd /usr/local/sbin/sshd /sbin/sshd; do
    if [ -x "$candidate" ]; then SSHD=$candidate; break; fi
done
[ -n "$SSHD" ] || die "sshd not found: install the OpenSSH server first"
# `sshd -V` exists since OpenSSH 9.2; older versions print the version in
# their usage text. Either way it is the first OpenSSH_x.y token.
SSHD_VERSION=$("$SSHD" -V 2>&1 | sed -n 's/.*OpenSSH_\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p' | head -n 1)
[ -n "$SSHD_VERSION" ] || die "cannot read the version of $SSHD"
MAJOR=${SSHD_VERSION% *} MINOR=${SSHD_VERSION#* }
if [ "$MAJOR" -lt 8 ] || { [ "$MAJOR" -eq 8 ] && [ "$MINOR" -lt 2 ]; }; then
    die "OpenSSH $MAJOR.$MINOR is too old: 8.2 or newer is required (sshd_config Include)"
fi
[ -f /etc/ssh/ssh_host_ed25519_key.pub ] ||
    die "no ed25519 host key (/etc/ssh/ssh_host_ed25519_key.pub): create it with 'ssh-keygen -A' and restart sshd"
[ -z "$CA_FILE" ] || [ -r "$CA_FILE" ] || die "cannot read --ca-file $CA_FILE"

# ── sshd_config must read sshd_config.d ──
includes_dropins() {
    # An Include of sshd_config.d before the first Match block.
    awk '
        { line = $0; sub(/^[ \t]+/, "", line) }
        tolower(line) ~ /^match[ \t]/ { exit }
        tolower(line) ~ /^include[ \t=]/ && line ~ /sshd_config\.d\// { found = 1; exit }
        END { exit found ? 0 : 1 }
    ' "$SSHD_CONFIG"
}
if ! includes_dropins; then
    if [ "$ADD_INCLUDE" -eq 1 ]; then
        "$SSHD" -t || die "sshd configuration is already invalid ('sshd -t' fails); fix it first"
        BACKUP="$SSHD_CONFIG.jafari-team.bak"
        cp -p "$SSHD_CONFIG" "$BACKUP"
        TMP=$(mktemp "$SSHD_CONFIG.XXXXXX")
        { printf '%s\n' "# Added by the jafari-team-agent installer (backup: $BACKUP)" "$INCLUDE_LINE"; cat "$SSHD_CONFIG"; } >"$TMP"
        chmod --reference="$SSHD_CONFIG" "$TMP" 2>/dev/null || chmod 644 "$TMP"
        mkdir -p /etc/ssh/sshd_config.d
        mv "$TMP" "$SSHD_CONFIG"
        if ! "$SSHD" -t; then
            cp -p "$BACKUP" "$SSHD_CONFIG"
            die "sshd rejected the Include line; $SSHD_CONFIG was restored from $BACKUP"
        fi
        say "added '$INCLUDE_LINE' to $SSHD_CONFIG (backup: $BACKUP)"
    else
        say "WARNING: $SSHD_CONFIG does not include /etc/ssh/sshd_config.d/*.conf."
        say "WARNING: add the line '$INCLUDE_LINE' at its top, or run this installer with --add-include."
        say "WARNING: until then the agent reports an error and changes nothing in sshd."
    fi
fi

# ── binary ──
if [ -n "$URL" ]; then
    [ -n "$SHA256" ] || die "--download-url needs --sha256 (the checksum shown by the Team Server)"
    BINARY=$(mktemp /tmp/jafari-team-agent.XXXXXX)
    trap 'rm -f "$BINARY"' EXIT
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=https' --tlsv1.2 ${CA_FILE:+--cacert "$CA_FILE"} -o "$BINARY" "$URL" ||
            die "download failed: $URL"
    elif command -v wget >/dev/null 2>&1; then
        wget -q ${CA_FILE:+--ca-certificate="$CA_FILE"} -O "$BINARY" "$URL" || die "download failed: $URL"
    else
        die "neither curl nor wget is installed; copy the binary and use --binary"
    fi
    ACTUAL=$(sha256sum "$BINARY" | cut -d ' ' -f 1)
    [ "$ACTUAL" = "$SHA256" ] || die "checksum mismatch: expected $SHA256, got $ACTUAL"
fi
if [ -n "$BINARY" ]; then
    [ -f "$BINARY" ] || die "no such file: $BINARY"
    # install(1) replaces the file by rename: safe while the old one runs.
    install -m 0755 -o root -g root "$BINARY" "$BIN.new"
    mv -f "$BIN.new" "$BIN"
    say "installed $BIN ($("$BIN" version))"
elif [ -x "$BIN" ]; then
    say "using the installed $BIN ($("$BIN" version))"
else
    die "no agent binary: install the deb/rpm, or pass --binary PATH or --download-url URL --sha256 HEX"
fi

# ── service unit (the package ships its own) ──
if [ ! -f "$PACKAGED_UNIT" ]; then
    TMP=$(mktemp "$UNIT.XXXXXX")
    cat >"$TMP" <<'UNIT_EOF'
# Jafari Terminal Teams agent (docs/teams/ARCHITECTURE.md §2, TD-012).
#
# Runs as root: it writes sshd's team files under /etc/ssh, checks them with
# `sshd -t` (which reads the host keys), reloads sshd and reads sshd's log.
# Everything else is closed off below. It listens on nothing and only makes
# outgoing HTTPS requests to the Team Server.
[Unit]
Description=Jafari Terminal Teams agent (sshd trust, revocation list, login events)
Wants=network-online.target
After=network-online.target ssh.service sshd.service
# Not enrolled, nothing to do: `jafari-team-agent enroll` creates this file.
ConditionPathExists=/var/lib/jafari-team-agent/state.json

[Service]
Type=simple
ExecStart=/usr/bin/jafari-team-agent run
# The agent exits 0 after `unenroll`; anything else is restarted.
Restart=on-failure
RestartSec=10
TasksMax=64

# State: enrolment, agent token (0600), event queue.
StateDirectory=jafari-team-agent
StateDirectoryMode=0700

# File system: read-only except sshd's configuration directory and the state.
ProtectSystem=strict
ReadWritePaths=/etc/ssh
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes

# Privileges. NoNewPrivileges is compatible with reloading sshd: the agent
# is already root and asks systemd (`systemctl reload`) or signals sshd.
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_CHOWN CAP_FOWNER CAP_KILL
AmbientCapabilities=
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictRealtime=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM

# Network: outgoing TCP to the Team Server; AF_UNIX for systemctl and
# journalctl, AF_NETLINK for the resolver. No listening socket is opened.
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK

[Install]
WantedBy=multi-user.target
UNIT_EOF
    chmod 644 "$TMP"
    mv -f "$TMP" "$UNIT"
fi
install -d -m 0700 -o root -g root /var/lib/jafari-team-agent
systemctl daemon-reload

# ── enrolment ──
set +e
"$BIN" status >/dev/null 2>&1
STATUS=$?
set -e
if [ "$STATUS" -eq 1 ] || [ "$FORCE" -eq 1 ]; then
    [ -n "$TOKEN" ] || [ -n "$TOKEN_FILE" ] || die "--token (or --token-file, or JAFARI_TEAM_ENROLL_TOKEN) is required to enrol"
    systemctl stop jafari-team-agent.service >/dev/null 2>&1 || true
    set -- enroll --server "$SERVER"
    [ -z "$TOKEN_FILE" ] || set -- "$@" --token-file "$TOKEN_FILE"
    [ -z "$CA_FILE" ] || set -- "$@" --ca-file "$CA_FILE"
    [ "$FORCE" -eq 0 ] || set -- "$@" --force
    # The token travels in the environment, not in the agent's arguments.
    JAFARI_TEAM_ENROLL_TOKEN="$TOKEN" "$BIN" "$@" || die "enrolment failed"
else
    say "already enrolled; keeping the enrolment (use --force to enrol again)"
fi

# ── service ──
systemctl enable jafari-team-agent.service >/dev/null
if [ "$START" -eq 1 ]; then
    systemctl restart jafari-team-agent.service
    sleep 3
    systemctl is-active --quiet jafari-team-agent.service ||
        die "the service did not stay up: journalctl -u jafari-team-agent -n 50"
    "$BIN" status || true
    say "done. Logs: journalctl -u jafari-team-agent"
else
    say "done. Start it with: systemctl start jafari-team-agent"
fi
