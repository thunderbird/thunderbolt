#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Re-initializes src-tauri/gen/android for the .dev identifier (tauri.dev.conf.json).
#
# `tauri android init` rebuilds Tauri's default scaffold, so it drops the hand-maintained native
# sources committed under gen/android (docs/internals/development/mobile-setup.md). Without
# PlatformUtilsPlugin the app aborts at startup, so this carries them into the fresh scaffold.

set -euo pipefail

cd "$(dirname "$0")/.."

gen=src-tauri/gen/android
main=$gen/app/src/main
plugin=$main/java/net/thunderbird/thunderbolt/PlatformUtilsPlugin.kt
activity=$main/java/net/thunderbird/thunderbolt/MainActivity.kt
manifest=$main/AndroidManifest.xml

stash=$(mktemp -d)
trap 'rm -rf "$stash"' EXIT

# Prefer the working tree so uncommitted edits survive; a tree an earlier re-init clobbered has only HEAD.
keep() {
  mkdir -p "$stash/$(dirname "$1")"
  if [ -f "$1" ]; then cp "$1" "$stash/$1"; else git show "HEAD:$1" >"$stash/$1"; fi
}

keep "$plugin"
keep "$activity"

# The voice-mode block is the only hand-maintained part of the manifest; the rest is regenerated.
voice=$(git show "HEAD:$manifest" | sed -n '/Voice mode:/,/hardware.microphone/p')
if [ -z "$voice" ]; then
  echo "No voice-mode block found in the committed $manifest" >&2
  exit 1
fi
{
  echo
  echo "$voice"
} >"$stash/voice.xml"

rm -rf "$gen"
bun tauri android init --config src-tauri/tauri.dev.conf.json

# Rust registers the plugin by its production package, so it keeps that path whatever the identifier.
mkdir -p "$(dirname "$plugin")"
cp "$stash/$plugin" "$plugin"

# The scaffold's MainActivity sits in the package of the identifier it was generated for. Keep that
# package and swap in our body.
scaffold_activity=$(find "$main/java" -name MainActivity.kt | head -n 1)
package=$(sed -n 's/^package //p' "$scaffold_activity")
sed "s/^package .*/package $package/" "$stash/$activity" >"$scaffold_activity"

sed "/android.permission.INTERNET/r $stash/voice.xml" "$manifest" >"$stash/manifest.xml"
if ! grep -q RECORD_AUDIO "$stash/manifest.xml"; then
  echo "Could not place the voice-mode block: no INTERNET permission in the generated $manifest" >&2
  exit 1
fi
cp "$stash/manifest.xml" "$manifest"
