#!/usr/bin/env bash
# Builds installers for the current OS (Phase 10). Nothing is uploaded.
# Called by .github/workflows/release.yml; by hand: ./deploy.sh build --release [bundle,…]
#
#   scripts/build-release.sh [bundle,…]     e.g. deb,appimage  (default: all for this OS)
#
# 1. checks that every version number agrees (scripts/version.mjs check) and
#    writes LICENSE, NOTICE and THIRD_PARTY_NOTICES.md for the installers
#    (scripts/third-party-notices.mjs, ADR-0040)
# 2. builds the CLI and places it where Tauri expects a sidecar
#    (binaries/jafari-<target-triple>[.exe]) — installers ship both binaries
# 3. `tauri build` with tauri.release.conf.json merged over tauri.conf.json;
#    with TAURI_SIGNING_PRIVATE_KEY (and _PASSWORD) set, also
#    tauri.updater.conf.json: every installer gets its updater signature
#    (`*.sig`, macOS also `.app.tar.gz`) for latest.json (ADR-0036)
# Output: target/release/bundle/<format>/ (under $CARGO_TARGET_DIR when it is set)
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/version.mjs check
node scripts/third-party-notices.mjs
TRIPLE="$(rustc -vV | sed -n 's/^host: //p')"
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
EXT=""; case "$TRIPLE" in *windows*) EXT=".exe" ;; esac
cargo build --release --locked -p jafari-terminal-cli
mkdir -p apps/desktop/src-tauri/binaries
cp "$TARGET_DIR/release/jafari$EXT" "apps/desktop/src-tauri/binaries/jafari-$TRIPLE$EXT"
ARGS=(--config src-tauri/tauri.release.conf.json)
if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  ARGS+=(--config src-tauri/tauri.updater.conf.json)
else
  echo "TAURI_SIGNING_PRIVATE_KEY not set: installers without updater signatures"
fi
if [ -n "${1:-}" ]; then ARGS+=(--bundles "$1"); else
  case "$TRIPLE" in
    *linux*) ARGS+=(--bundles deb,rpm,appimage) ;;
    *windows*) ARGS+=(--bundles nsis,msi) ;;
    *apple*) ARGS+=(--bundles app,dmg) ;;
  esac
fi
pnpm --filter @jafari-terminal/desktop tauri build "${ARGS[@]}"
echo "Installers:"; find "$TARGET_DIR/release/bundle" -maxdepth 2 -type f \( -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' -o -name '*.exe' -o -name '*.msi' -o -name '*.dmg' -o -name '*.app.tar.gz' -o -name '*.sig' \) -print
