#!/bin/sh
# Starts rsyslog and sshd on 127.0.0.1:$SSH_PORT (the container shares the
# host's network namespace so that the agent can reach a Team Server that
# listens on the host's loopback only).
set -eu
: "${SSH_PORT:?SSH_PORT is required}"

# Only an ed25519 host key: that is the key the Team Server certifies.
ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
cat >/etc/ssh/sshd_config.d/10-e2e.conf <<CONF
Port $SSH_PORT
ListenAddress 127.0.0.1
HostKey /etc/ssh/ssh_host_ed25519_key
PasswordAuthentication no
KbdInteractiveAuthentication no
CONF

# rsyslog without the kernel log (not available in a container). The log
# file exists before the agent starts looking for it.
sed -i '/imklog/d' /etc/rsyslog.conf
: >/var/log/auth.log
if id syslog >/dev/null 2>&1; then chown syslog:adm /var/log/auth.log; fi
rsyslogd

/usr/sbin/sshd -t
exec /usr/sbin/sshd -D
