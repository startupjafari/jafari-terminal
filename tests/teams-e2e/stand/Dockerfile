# OpenSSH target of the manual test stand (tests/teams-e2e/stand.sh).
# Test fixture only: the password below is a documented test value.
#
# Like tests/teams-e2e/docker (Ubuntu, sshd logging through rsyslog to
# /var/log/auth.log, glibc for the debug agent built on this machine), plus
# what a person needs to try «Подготовить сервер» by hand: sudo and a personal
# login `ops` with a password. No systemd in the image.
ARG BASE=ubuntu:24.04
FROM ${BASE}
ARG OPS_PASSWORD=Stand-ops-2026!
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        openssh-server openssh-client rsyslog ca-certificates procps sudo util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash deploy && useradd -m -s /bin/bash legacy \
 && useradd -m -s /bin/bash -G sudo ops \
 && usermod -p '*' deploy && usermod -p '*' legacy \
 && echo "ops:${OPS_PASSWORD}" | chpasswd \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
 && mkdir -p /run/sshd
COPY entrypoint.sh /entrypoint.sh
CMD ["/entrypoint.sh"]
