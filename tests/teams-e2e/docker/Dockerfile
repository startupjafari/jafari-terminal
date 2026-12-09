# Disposable OpenSSH target for tests/teams-e2e/run.sh. Test fixture only.
#
# Ubuntu rather than the spike's Alpine: the debug build of jafari-team-agent
# made on the development machine is linked against glibc (pass another
# glibc-based image with --build-arg BASE=… if the host's glibc is older).
# sshd logs through rsyslog to /var/log/auth.log, which is what the agent
# follows on a server without journald.
ARG BASE=ubuntu:24.04
FROM ${BASE}
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        openssh-server openssh-client rsyslog ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/sh deploy && useradd -m -s /bin/sh legacy \
 && usermod -p '*' deploy && usermod -p '*' legacy \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
 && mkdir -p /run/sshd
COPY entrypoint.sh /entrypoint.sh
CMD ["/entrypoint.sh"]
