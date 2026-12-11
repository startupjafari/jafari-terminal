#!/bin/sh
# deb prerm / rpm %preun of jafari-team-agent.
#
# On removal (not on upgrade) the team settings are taken out of sshd first:
# a server left trusting the team CA with nobody updating its revocation
# list would keep accepting revoked certificates until they expire.
set -e
case "$1" in
    remove | purge | 0) ;;
    *) exit 0 ;; # upgrade
esac
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl disable --now jafari-team-agent.service >/dev/null 2>&1 || true
fi
if [ -f /var/lib/jafari-team-agent/state.json ] || [ -f /etc/ssh/sshd_config.d/50-jafari-team.conf ]; then
    if ! /usr/bin/jafari-team-agent unenroll; then
        echo "WARNING: jafari-team-agent could not remove the team settings from sshd (see above)." >&2
        echo "WARNING: sshd still trusts the team CA and its revocation list is no longer updated." >&2
        echo "WARNING: remove /etc/ssh/sshd_config.d/50-jafari-team.conf, run 'sshd -t', reload sshd," >&2
        echo "WARNING: then delete /etc/ssh/jafari-team." >&2
    fi
fi
exit 0
