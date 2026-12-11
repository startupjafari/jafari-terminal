# syntax=docker/dockerfile:1
#
# Jafari Teams SSH gateway image (docs/teams/ADMIN_GUIDE.md §25).
# Released as ghcr.io/startupjafari/jafari-team-gateway:<version>. Build from the
# repository root:
#
#   docker build -f deploy/team-gateway/Dockerfile -t jafari-team-gateway:<version> .
#
# Enrol once (the state volume keeps the host key and the gateway token):
#
#   docker run --rm -i -v jafari-gw:/var/lib/jafari-team-gateway \
#     jafari-team-gateway:<version> enroll --server https://team.example.com --token-file - <token.txt
#
# then run it with the same volume (it listens on 2222 in the container).

# Keep RUST_VERSION in step with rust-toolchain.toml and NODE_VERSION with .nvmrc.
ARG RUST_VERSION=1.100.0
ARG NODE_VERSION=24
ARG DEBIAN_RELEASE=bookworm

# ── 1. gateway binary ────────────────────────────────────────────────────────
FROM rust:${RUST_VERSION}-${DEBIAN_RELEASE} AS build
WORKDIR /src
# cargo-auditable records the linked crates in the binary (image SBOM, scanners).
ARG CARGO_AUDITABLE_VERSION=0.7.8
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked --quiet cargo-auditable --version "${CARGO_AUDITABLE_VERSION}"
COPY . .
# The target cache is shared by every build on this machine and cargo decides
# freshness by mtime: touching the workspace sources makes it rebuild the
# workspace crates every time (dependencies stay cached). Same as the Team
# Server image.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    find crates -name '*.rs' -exec touch {} + \
 && cargo auditable build --release --locked -p jafari-team-gateway --bin jafari-team-gateway \
 && install -m 0755 target/release/jafari-team-gateway /usr/local/bin/jafari-team-gateway
# What the third-party notices need from the Rust side (ADR-0040): the
# dependency graph and the crates' own licence files, at the paths the graph
# names (the registry is a cache mount, gone after this step).
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    mkdir -p /notices/registry \
 && cargo metadata --format-version 1 --locked > /notices/cargo-metadata.json \
 && cd /usr/local/cargo/registry/src \
 && find . -mindepth 3 -maxdepth 3 -type f \( -iname 'licen[cs]e*' -o -iname 'copying*' \
      -o -iname 'notice*' -o -iname 'copyright*' -o -iname 'unlicense*' \) \
      -exec cp --parents {} /notices/registry/ \;

# ── 2. third-party notices of the crates the gateway links ──────────────────
# Same script and output as `node scripts/third-party-notices.mjs --target gateway`.
FROM node:${NODE_VERSION}-${DEBIAN_RELEASE}-slim AS notices
WORKDIR /src
COPY --from=build /notices/registry /usr/local/cargo/registry/src
COPY --from=build /notices/cargo-metadata.json /tmp/cargo-metadata.json
COPY LICENSE NOTICE ./
COPY scripts/third-party-notices.mjs scripts/
COPY scripts/license-texts scripts/license-texts
RUN node scripts/third-party-notices.mjs --target gateway \
      --cargo-metadata /tmp/cargo-metadata.json --out /notices \
 && test -s /notices/THIRD_PARTY_NOTICES.md

# ── 3. runtime ───────────────────────────────────────────────────────────────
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
# LICENSE, NOTICE and THIRD_PARTY_NOTICES.md (ADR-0040, OPEN_DETAILS D-18).
COPY --from=notices /notices/ /usr/share/doc/jafari-team-gateway/

# The gateway is not root and needs no capability: 2222 is above 1024.
# Publish it as 22 on the host if people should not type a port.
ENV JAFARI_GATEWAY_LISTEN=0.0.0.0:2222 \
    JAFARI_GATEWAY_STATE_DIR=/var/lib/jafari-team-gateway
USER 10002:10002
VOLUME ["/var/lib/jafari-team-gateway"]
EXPOSE 2222
ENTRYPOINT ["/usr/local/bin/jafari-team-gateway"]
CMD ["run"]
