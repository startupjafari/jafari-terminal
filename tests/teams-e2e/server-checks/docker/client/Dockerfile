# The people's side of tests/teams-e2e/server-checks/: a "browser"
# (teamctl.py, oidc_browser.py), the OpenSSH client with a team certificate,
# and the Terminal's own team client (the team_e2e example, built on the
# host: Ubuntu 24.04 for the same glibc). Test fixture only.
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        python3 openssh-client curl jq ca-certificates openssl netcat-openbsd \
 && rm -rf /var/lib/apt/lists/*
CMD ["sleep", "infinity"]
