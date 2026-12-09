# syntax=docker/dockerfile:1
#
# Jafari Team Server image (docs/teams/ADMIN_GUIDE.md §3).
# Build from the repository root — the context must contain the whole workspace:
#
#   docker build -f deploy/team-server/Dockerfile -t jafari-team-server:<version> .
#
# Three stages: the web admin (static files), the server binary, and a small
# runtime image that runs as a non-root user. Nothing is downloaded at run time
# and the image never calls home (TD-002).

# Keep RUST_VERSION in step with rust-toolchain.toml and NODE_VERSION with .nvmrc.
ARG RUST_VERSION=1.100.0
ARG NODE_VERSION=24
ARG DEBIAN_RELEASE=bookworm

# ── 1. web admin: apps/team-admin → dist ─────────────────────────────────────
FROM node:${NODE_VERSION}-${DEBIAN_RELEASE}-slim AS admin
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY packages packages
COPY apps/team-admin apps/team-admin
# Path filter: the admin and the workspace packages it depends on, nothing else.
RUN pnpm install --frozen-lockfile --filter "./apps/team-admin..."
# TODO(reconcile): the script name `build` and the output folder `dist` follow
# apps/desktop; confirm once apps/team-admin lands (docs/teams/OPEN_DETAILS.md D-12).
RUN pnpm --dir apps/team-admin build

# ── 2. server binary ─────────────────────────────────────────────────────────
FROM rust:${RUST_VERSION}-${DEBIAN_RELEASE} AS build
WORKDIR /src
COPY . .
# Present before `cargo build` in case the server embeds the admin at compile
# time; the runtime stage also ships it as files (OPEN_DETAILS.md D-06).
COPY --from=admin /src/apps/team-admin/dist apps/team-admin/dist
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p jafari-team-server --bin jafari-team-server \
 && install -m 0755 target/release/jafari-team-server /usr/local/bin/jafari-team-server

# ── 3. runtime ───────────────────────────────────────────────────────────────
FROM debian:${DEBIAN_RELEASE}-slim AS runtime
# ca-certificates: outgoing HTTPS to the customer's identity provider and SIEM.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 jafari-team \
 && useradd --system --uid 10001 --gid 10001 --no-create-home \
      --home-dir /nonexistent --shell /usr/sbin/nologin jafari-team \
 && install -d -o 10001 -g 10001 -m 0700 /var/lib/jafari-team-server

COPY --from=build /usr/local/bin/jafari-team-server /usr/local/bin/jafari-team-server
COPY --from=admin /src/apps/team-admin/dist /usr/share/jafari-team-server/admin
# TODO(reconcile): third-party licence notices for the server and the admin are
# not generated yet (ADR-0040; docs/teams/OPEN_DETAILS.md D-18).
COPY LICENSE NOTICE /usr/share/doc/jafari-team-server/

# TODO(reconcile): every JAFARI_TEAM_* name below is a placeholder until the
# server's configuration lands (docs/teams/OPEN_DETAILS.md D-01…D-06).
ENV JAFARI_TEAM_LISTEN_ADDR=0.0.0.0:8080 \
    JAFARI_TEAM_ADMIN_DIR=/usr/share/jafari-team-server/admin \
    JAFARI_TEAM_DATA_DIR=/var/lib/jafari-team-server

USER 10001:10001
WORKDIR /var/lib/jafari-team-server
EXPOSE 8080
VOLUME ["/var/lib/jafari-team-server"]

# GET /api/v1/meta is the contract's unauthenticated route
# (jafari-team-proto `routes::META`). Plain bash: no curl in the image.
# TODO(reconcile): port and plain HTTP assume TLS ends at a reverse proxy (D-07).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/bin/bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /api/v1/meta HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200'"]

ENTRYPOINT ["/usr/local/bin/jafari-team-server"]
# TODO(reconcile): subcommands `init`, `migrate`, `serve` are agreed; their flags are not (D-08).
CMD ["serve"]
