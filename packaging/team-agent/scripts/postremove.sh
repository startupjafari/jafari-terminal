#!/bin/sh
# deb postrm / rpm %postun of jafari-team-agent.
set -e
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl daemon-reload || true
fi
case "$1" in
    purge)
        # Whatever unenroll left (it removes its files itself on success).
        rm -rf /var/lib/jafari-team-agent
        ;;
esac
exit 0
