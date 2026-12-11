#!/usr/bin/env bash
# Release files of the Team agent (x86_64), attached to the GitHub release:
#
#   jafari-team-agent_<version>_amd64.deb
#   jafari-team-agent-<version>-1.x86_64.rpm
#   jafari-team-agent-<version>-linux-x86_64.tar.gz   binary, install.sh, LICENSE,
#                                                     NOTICE, THIRD_PARTY_NOTICES.md
#
#   packaging/team-agent/build-release.sh <version> [out-dir]   (default: dist/team-agent-release)
#
# The binary is built in an Ubuntu 20.04 container, exactly like
# deploy/single-host/team.sh does: it needs glibc 2.31 and so runs on Ubuntu
# 20.04+, Debian 11+ and RHEL 9+ (docs/teams/ADMIN_GUIDE.md §2). A binary built
# on the CI runner itself (Ubuntu 24.04, glibc 2.39) would not start there.
# cargo-auditable records the linked crates in the binary (SBOM, scanners).
#
# Needs Docker and nfpm (NFPM=<path>, default `nfpm` in PATH; the workflow
# downloads a checksum-verified release). Rust and Node run in containers.
# AGENT_BUILD_VOLUME names the Docker volume that caches rustup, the crate
# registry and the target directory between runs (default jafari-team-agent-build).
set -euo pipefail

VERSION=${1:?usage: build-release.sh <version> [out-dir]}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=${2:-$ROOT/dist/team-agent-release}
NFPM=${NFPM:-nfpm}
VOLUME=${AGENT_BUILD_VOLUME:-jafari-team-agent-build}
CARGO_AUDITABLE_VERSION=0.7.8
# The glibc the agent may need at most: Ubuntu 20.04 (Debian 11 has the same).
MAX_GLIBC=2.31

say() { printf '# %s\n' "$*"; }

case "$VERSION" in
[0-9]*.[0-9]*.[0-9]*) ;;
*) echo "build-release.sh: not a version: $VERSION" >&2; exit 2 ;;
esac
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
STAGE=$ROOT/dist/team-agent # the paths packaging/team-agent/nfpm.yaml reads
rm -rf "$STAGE"
mkdir -p "$STAGE/licenses"

say "building jafari-team-agent $VERSION on Ubuntu 20.04"
docker run --rm -v "$ROOT:/src:ro" -v "$VOLUME:/cache" -v "$STAGE:/stage" \
  -e CARGO_TARGET_DIR=/cache/target -e RUSTUP_HOME=/cache/rustup -e CARGO_HOME=/cache/cargo \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" -e CARGO_AUDITABLE_VERSION="$CARGO_AUDITABLE_VERSION" \
  ubuntu:20.04 bash -euc '
    export DEBIAN_FRONTEND=noninteractive PATH=/cache/cargo/bin:$PATH
    apt-get update -qq && apt-get install -y -qq curl ca-certificates build-essential pkg-config >/dev/null
    [ -x /cache/cargo/bin/rustup ] ||
      curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path
    cd /src # rust-toolchain.toml picks the toolchain
    cargo auditable --version 2>/dev/null | grep -q " $CARGO_AUDITABLE_VERSION" ||
      cargo install --locked --quiet cargo-auditable --version "$CARGO_AUDITABLE_VERSION"
    cargo auditable build --release --locked -q -p jafari-team-agent
    install -m 0755 /cache/target/release/jafari-team-agent /stage/jafari-team-agent
    cargo metadata --format-version 1 --locked >/stage/cargo-metadata.json
    chown -R "$HOST_UID:$HOST_GID" /stage'

BIN=$STAGE/jafari-team-agent
"$BIN" --version
if command -v objdump >/dev/null; then
  need=$(objdump -T "$BIN" | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -V | tail -n 1)
  if [ "$(printf '%s\n%s\n' "$need" "$MAX_GLIBC" | sort -V | tail -n 1)" != "$MAX_GLIBC" ]; then
    echo "build-release.sh: the agent needs glibc $need, more than $MAX_GLIBC" >&2
    exit 1
  fi
  say "needs glibc $need (at most $MAX_GLIBC)"
fi

# LICENSE, NOTICE, THIRD_PARTY_NOTICES.md (ADR-0040): the notices script in a
# Node container over the graph cargo wrote, with the crates at the same paths
# (the same volume).
say "third-party notices"
docker run --rm --user "$(id -u):$(id -g)" -v "$ROOT:/src:ro" -v "$VOLUME:/cache:ro" -v "$STAGE:/stage" \
  node:24-bookworm-slim node /src/scripts/third-party-notices.mjs --target agent \
  --cargo-metadata /stage/cargo-metadata.json --out /stage/licenses >/dev/null
test -s "$STAGE/licenses/THIRD_PARTY_NOTICES.md"

say "deb and rpm"
(
  cd "$ROOT"
  export VERSION NFPM_ARCH=amd64 NFPM_MAINTAINER="Jafari Terminal <noreply@invalid>"
  "$NFPM" package --config packaging/team-agent/nfpm.yaml --packager deb --target "$OUT/"
  "$NFPM" package --config packaging/team-agent/nfpm.yaml --packager rpm --target "$OUT/"
)

say "archive"
name=jafari-team-agent-$VERSION
tmp=$(mktemp -d)
mkdir "$tmp/$name"
install -m 0755 "$BIN" "$tmp/$name/jafari-team-agent"
install -m 0644 "$ROOT/packaging/team-agent/install.sh" "$tmp/$name/install.sh"
install -m 0644 "$STAGE/licenses/LICENSE" "$STAGE/licenses/NOTICE" \
  "$STAGE/licenses/THIRD_PARTY_NOTICES.md" "$tmp/$name/"
tar -C "$tmp" -czf "$OUT/$name-linux-x86_64.tar.gz" --owner=0 --group=0 --sort=name "$name"
rm -rf "$tmp"

ls -l "$OUT"
