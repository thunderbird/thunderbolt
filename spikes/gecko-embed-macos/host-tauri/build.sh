#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Build the stage 4 Tauri host and wrap it in GeckoTauriHost.app next to the
# Gecko runtime (see tools/make-bundle.sh).
#
#   GECKO_OBJDIR=~/Websites/firefox/obj-gv-macos ./build.sh
#   "$GECKO_OBJDIR/dist/GeckoTauriHost.app/Contents/MacOS/gecko-tauri-host"
#
# PROFILE=release builds optimized (pair it with a release GECKO_OBJDIR).
# ENGINE=webview builds the WKWebView baseline instead: no Gecko, no bundle;
# the binary is target/<profile>/gecko-tauri-host.
set -euo pipefail

export GECKO_OBJDIR="${GECKO_OBJDIR:-$HOME/Websites/firefox/obj-gv-macos}"
PROFILE="${PROFILE:-debug}"
ENGINE="${ENGINE:-gecko}"
HERE="$(cd "$(dirname "$0")" && pwd)"

args=(--manifest-path "$HERE/Cargo.toml")
[[ "$PROFILE" == release ]] && args+=(--release)
[[ "$ENGINE" == webview ]] && args+=(--no-default-features)
cargo build "${args[@]}"

if [[ "$ENGINE" == gecko ]]; then
  "$HERE/../tools/make-bundle.sh" "$GECKO_OBJDIR" "$HERE/target/$PROFILE/gecko-tauri-host" \
    "$HERE/Info.plist" "$GECKO_OBJDIR/dist/GeckoTauriHost.app"
fi
