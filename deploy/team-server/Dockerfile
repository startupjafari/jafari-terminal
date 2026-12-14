# syntax=docker/dockerfile:1
#
# Jafari Team Server image (docs/teams/ADMIN_GUIDE.md §3).
# Build from the repository root — the context must contain the whole workspace:
#
#   docker build -f deploy/team-server/Dockerfile -t jafari-team-server:<version> .
#
# Four stages: the web admin (static files), the server binary, the third-party
# notices, and a small runtime image that runs as a non-root user. Nothing is downloaded at run time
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
# pnpm needs the manifest of every workspace member named in
# pnpm-workspace.yaml to resolve the frozen lockfile; the desktop app itself
# is not installed (see the filter below).
COPY apps/desktop/package.json apps/desktop/package.json
# The admin has no tokens of its own: src/styles/index.css imports the desktop
# stylesheet (`../../../desktop/src/styles/index.css`), which pulls in
# tokens.css, shadcn-tailwind.css and desktop.css from the same folder. Their
# bare imports (tailwindcss, tw-animate-css, @fontsource-variable/inter) must
# resolve from apps/desktop, hence the symlink after the install.
COPY apps/desktop/src/styles apps/desktop/src/styles
# The admin's mock mode imports its demo data from the repository's seed.json.
# A normal build leaves the mock out of the bundle, but `tsc -b` still checks
# src/mock, so the file has to be there.
COPY seed.json ./
# Path filter: the admin and the workspace packages it depends on, nothing else.
RUN pnpm install --frozen-lockfile --filter "./apps/team-admin..." \
 && ln -s ../team-admin/node_modules apps/desktop/node_modules
# `build` = `tsc -b && vite build`, output in apps/team-admin/dist.
RUN pnpm --dir apps/team-admin build

# ── 2. server binary ─────────────────────────────────────────────────────────
FROM rust:${RUST_VERSION}-${DEBIAN_RELEASE} AS build
WORKDIR /src
# cargo-auditable records the crates linked into the binary in the binary
# itself: the image SBOM (syft) and scanners then see them, not only the
# Debian packages.
ARG CARGO_AUDITABLE_VERSION=0.7.8
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked --quiet cargo-auditable --version "${CARGO_AUDITABLE_VERSION}"
COPY . .
# The admin is not embedded in the binary: the server reads it from
# JAFARI_TEAM_ADMIN_DIR at run time (only its own login page is compiled in).
# The target cache is shared by every build on this machine (other
# checkouts, other versions) and cargo decides freshness by mtime: a file
# copied in with an older mtime than a cached artefact built from different
# code would be taken as built. Touching the workspace sources makes cargo
# rebuild the workspace crates every time (dependencies stay cached).
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    find crates -name '*.rs' -exec touch {} + \
 && cargo auditable build --release --locked -p jafari-team-server --bin jafari-team-server \
 && install -m 0755 target/release/jafari-team-server /usr/local/bin/jafari-team-server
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

# ── 3. third-party notices: Rust crates and the admin's npm packages ─────────
# Same script and output as `node scripts/third-party-notices.mjs --target team`.
FROM admin AS notices
COPY --from=build /notices/registry /usr/local/cargo/registry/src
COPY --from=build /notices/cargo-metadata.json /tmp/cargo-metadata.json
COPY LICENSE NOTICE ./
COPY scripts/third-party-notices.mjs scripts/
COPY scripts/license-texts scripts/license-texts
RUN node scripts/third-party-notices.mjs --target team \
      --cargo-metadata /tmp/cargo-metadata.json --out /notices \
 && test -s /notices/THIRD_PARTY_NOTICES.md

# ── 4. runtime ───────────────────────────────────────────────────────────────
FROM debian:${DEBIAN_RELEASE}-slim AS runtime
# ca-certificates: outgoing HTTPS to the customer's identity provider and SIEM.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 jafari-team \
 && useradd --system --uid 10001 --gid 10001 --no-create-home \
      --home-dir /nonexistent --shell /usr/sbin/nologin jafari-team

COPY --from=build /usr/local/bin/jafari-team-server /usr/local/bin/jafari-team-server
COPY --from=admin /src/apps/team-admin/dist /usr/share/jafari-team-server/admin
# LICENSE, NOTICE and THIRD_PARTY_NOTICES.md (ADR-0040, OPEN_DETAILS D-18).
COPY --from=notices /notices/ /usr/share/doc/jafari-team-server/

# The server keeps no files: all state, the sealed CA keys included, is in
# PostgreSQL. Required at run time: JAFARI_TEAM_PUBLIC_URL,
# JAFARI_TEAM_DATABASE_URL and JAFARI_TEAM_SECRET (or JAFARI_TEAM_SECRET_FILE).
# The default listen address is 127.0.0.1:8080; a container must listen on all
# interfaces.
ENV JAFARI_TEAM_LISTEN=0.0.0.0:8080 \
    JAFARI_TEAM_ADMIN_DIR=/usr/share/jafari-team-server/admin

USER 10001:10001
WORKDIR /
EXPOSE 8080

# GET /readyz (jafari-team-proto `phase2::routes::READYZ`) answers 200 only
# while the database answers and its schema is the one this binary knows.
# Plain bash: no curl in the image. The server speaks
# plain HTTP only: TLS ends at a reverse proxy in front of it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/bin/bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /readyz HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200'"]

ENTRYPOINT ["/usr/local/bin/jafari-team-server"]
# Commands: `serve [--migrate]`, `migrate`, `init --space <slug> --owner-email
# <email> [--name …] [--owner-login …] [--owner-name …]`, `version`.
CMD ["serve"]
