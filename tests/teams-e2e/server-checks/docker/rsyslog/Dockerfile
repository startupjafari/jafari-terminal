# A SIEM stand-in for tests/teams-e2e/server-checks/siem.sh: rsyslog with a
# TLS listener (RFC 5425 framing, gtls driver) that writes what it receives
# to /var/log/remote/team.log. Test fixture only.
FROM debian:12
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends rsyslog rsyslog-gnutls \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/log/remote
COPY rsyslog.conf /etc/rsyslog.conf
CMD ["rsyslogd", "-n", "-f", "/etc/rsyslog.conf"]
