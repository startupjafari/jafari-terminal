#!/usr/bin/env bash
# Runs the SSH integration tests against real OpenSSH in Docker, then cleans up.
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'scripts/ssh-fixture.sh down' EXIT
scripts/ssh-fixture.sh up
# shellcheck disable=SC1091
source target/ssh-fixture/env
cargo test -p jafari-ssh --test openssh -- --test-threads=2 "$@"
cargo test -p jafari-sftp --test openssh_sftp -- --test-threads=2 "$@"
cargo test -p jafari-core --test sftp_over_session "$@"
cargo test -p jafari-core --test remote_engine -- --test-threads=2 "$@"
# ── st3a: streaming engine + Log Viewer ──
cargo test -p jafari-core --test log_stream -- --test-threads=2 "$@"
# ── st3b: services, processes, storage, archives ──
cargo test -p jafari-core --test system_tools -- --test-threads=2 "$@"
# ── end st3b ──
# ── st4a: net/http ──
cargo test -p jafari-core --test net_engine -- --test-threads=2 "$@"
# ── end st4a ──
# ── st6a: kubernetes ──
cargo test -p jafari-core --test remote_k8s -- --test-threads=2 "$@"
# ── end st6a ──
cargo test -p jafari-tunnels --test openssh "$@"
