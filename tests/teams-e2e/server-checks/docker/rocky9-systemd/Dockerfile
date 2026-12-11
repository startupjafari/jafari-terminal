# Rocky Linux 9 with systemd as PID 1 and a stock OpenSSH server: a target
# server for tests/teams-e2e/server-checks/agent-systemd.sh. Test fixture only.
# Nothing of the agent is baked in: the script installs the rpm the way
# docs/teams/ADMIN_GUIDE.md §9.1 says.
FROM rockylinux/rockylinux:9-ubi-init
RUN dnf -y -q install openssh-server openssh-clients procps-ng util-linux sudo \
 && dnf clean all \
 && useradd -m deploy && usermod -L deploy \
 && systemctl enable sshd \
 && systemctl mask getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
