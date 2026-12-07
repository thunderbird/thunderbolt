#!/usr/bin/env bash
# Build the stage 4 Tauri host and wrap it in GeckoTauriHost.app next to the
# Gecko runtime (see tools/make-bundle.sh).
#
#   GECKO_OBJDIR=~/Websites/firefox/obj-gv-macos ./build.sh
#   "$GECKO_OBJDIR/dist/GeckoTauriHost.app/Contents/MacOS/gecko-tauri-host"
set -euo pipefail

export GECKO_OBJDIR="${GECKO_OBJDIR:-$HOME/Websites/firefox/obj-gv-macos}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cargo build --manifest-path "$HERE/Cargo.toml"

"$HERE/../tools/make-bundle.sh" "$GECKO_OBJDIR" "$HERE/target/debug/gecko-tauri-host" \
  "$HERE/Info.plist" "$GECKO_OBJDIR/dist/GeckoTauriHost.app"
