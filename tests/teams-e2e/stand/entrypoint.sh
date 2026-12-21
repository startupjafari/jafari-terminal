#!/bin/sh
# One target of the manual test stand (and of deploy/lab): rsyslog, sshd on 127.0.0.1:$SSH_PORT
# (the container shares the host's network namespace, so the agent reaches a
# Team Server that listens on the host's loopback only) and, once the machine
# is enrolled, jafari-team-agent.
#
# /etc/ssh, /home and /var/lib/jafari-team-agent are volumes: the host key,
# what the agent or «Подготовить сервер» wrote and the agent's enrolment
# survive `./deploy.sh down teams` / `up teams`.
#
#   SSH_PORT        required
#   SSH_LISTEN      address sshd listens on (default 127.0.0.1; deploy/lab: 0.0.0.0)
#   STAND_PASSWORDS yes — password logins allowed (the agentless target)
set -eu
: "${SSH_PORT:?SSH_PORT is required}"
MOTD="${STAND_MOTD:-Jafari Teams stand target}"

# Only an ed25519 host key: that is the key the Team Server certifies.
[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
if [ "${STAND_PASSWORDS:-no}" = yes ]; then PASSWORDS=yes; else PASSWORDS=no; fi
mkdir -p /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/10-stand.conf <<CONF
Port $SSH_PORT
ListenAddress ${SSH_LISTEN:-127.0.0.1}
HostKey /etc/ssh/ssh_host_ed25519_key
PasswordAuthentication $PASSWORDS
KbdInteractiveAuthentication no
CONF
printf '%s\n' "$MOTD" >/etc/motd

# rsyslog without the kernel log (not available in a container). The log
# file exists before the agent starts looking for it.
sed -i '/imklog/d' /etc/rsyslog.conf
: >/var/log/auth.log
if id syslog >/dev/null 2>&1; then chown syslog:adm /var/log/auth.log; fi
rsyslogd

# The agent, as soon as (and whenever) this machine is enrolled.
if [ -x /usr/bin/jafari-team-agent ]; then
  (
    while :; do
      if [ -f /var/lib/jafari-team-agent/state.json ]; then
        jafari-team-agent run >>/var/log/jafari-team-agent.log 2>&1 || true
      fi
      sleep 3
    done
  ) &
fi

/usr/sbin/sshd -t
exec /usr/sbin/sshd -D
