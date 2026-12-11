# Debian 12 with systemd as PID 1 and a stock OpenSSH server. Test fixture of
# tests/teams-e2e/server-checks/: the agent's target (agent-systemd.sh), the
# Team Server's machine (server-systemd.sh) and the server prepared by hand
# (manual-prep.sh). Nothing of Jafari is baked in.
FROM debian:12
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        systemd systemd-sysv dbus openssh-server openssh-client procps sudo curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash deploy && usermod -L deploy \
 && systemctl mask getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
