#!/usr/bin/env bash
# Runs the Teams phase 0 prototype against one disposable OpenSSH container.
# Everything it creates — container, image layer cache aside, keys — is removed on exit.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${JAFARI_TERMINAL_TEAMS_SPIKE_PORT:-22240}"
IMAGE=jafari-terminal-teams-spike-sshd:latest
NAME=jafari-terminal-teams-spike
WORK="$(mktemp -d -t jafari-terminal-teams-spike.XXXXXX)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "# toolchain: $(rustc --version) | $(docker --version) | $(ssh -V 2>&1)"
cargo build --release --quiet
docker build -q -t "$IMAGE" docker/ >/dev/null
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:22" "$IMAGE" >/dev/null
for _ in $(seq 1 50); do
  docker exec "$NAME" test -f /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null && break
  sleep 0.1
done
echo "# sshd: $(docker exec "$NAME" sshd -V 2>&1 | head -1)"
./target/release/jafari-terminal-teams-cert-spike "$NAME" "$PORT" "$WORK"
