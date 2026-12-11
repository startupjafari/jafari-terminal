#!/bin/sh
# deb postinst / rpm %post of jafari-team-agent.
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload || true
    # Start on boot once enrolled (the unit has ConditionPathExists).
    systemctl enable jafari-team-agent.service >/dev/null 2>&1 || true
    if [ -f /var/lib/jafari-team-agent/state.json ]; then
        # Upgrade of an enrolled server: run the new version.
        systemctl restart jafari-team-agent.service || true
    else
        echo "jafari-team-agent is installed. Enrol this server with the command from the Team Server's admin"
        echo "(it reads the one-time token from standard input, then starts the service):"
        echo "  jafari-team-agent enroll --server https://<team server> --token-stdin"
        echo "  systemctl enable --now jafari-team-agent"
    fi
fi
exit 0
