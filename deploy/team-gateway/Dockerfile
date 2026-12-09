# syntax=docker/dockerfile:1
#
# Jafari Teams SSH gateway image (docs/teams/ADMIN_GUIDE.md §25).
# Build from the repository root:
#
#   docker build -f deploy/team-gateway/Dockerfile -t jafari-team-gateway:<version> .
#
# Enrol once (the state volume keeps the host key and the gateway token):
#
#   docker run --rm -i -v jafari-gw:/var/lib/jafari-team-gateway \
#     jafari-team-gateway:<version> enroll --server https://team.example.com --token-file - <token.txt
#
# then run it with the same volume (it listens on 2222 in the container).

ARG RUST_VERSION=1.100.0
ARG DEBIAN_RELEASE=bookworm

FROM rust:${RUST_VERSION}-${DEBIAN_RELEASE} AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p jafari-team-gateway --bin jafari-team-gateway \
 && install -m 0755 target/release/jafari-team-gateway /usr/local/bin/jafari-team-gateway

FROM debian:${DEBIAN_RELEASE}-slim AS runtime
# ca-certificates: HTTPS to the Team Server.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10002 jafari-gw \
 && useradd --system --uid 10002 --gid 10002 --no-create-home \
      --home-dir /nonexistent --shell /usr/sbin/nologin jafari-gw \
 && install -d -o 10002 -g 10002 -m 0700 /var/lib/jafari-team-gateway
COPY --from=build /usr/local/bin/jafari-team-gateway /usr/local/bin/jafari-team-gateway
COPY LICENSE NOTICE /usr/share/doc/jafari-team-gateway/

# The gateway is not root and needs no capability: 2222 is above 1024.
# Publish it as 22 on the host if people should not type a port.
ENV JAFARI_GATEWAY_LISTEN=0.0.0.0:2222 \
    JAFARI_GATEWAY_STATE_DIR=/var/lib/jafari-team-gateway
USER 10002:10002
VOLUME ["/var/lib/jafari-team-gateway"]
EXPOSE 2222
ENTRYPOINT ["/usr/local/bin/jafari-team-gateway"]
CMD ["run"]
