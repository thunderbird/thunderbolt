#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Build the Gecko helper (host-tauri/glue/helper): the process Gecko runs in,
# apart from the host. It goes next to XUL in the app's Contents/MacOS.
#
#   build-helper.sh <objdir> <out> <host Info.plist>
#
# The host starts the helper responsible for itself (geckoview_glue.m), so
# macOS asks the user about the helper's own camera, microphone and location
# use. That takes an Info.plist with usage descriptions, embedded in the
# binary: it's named after the host and identified as <host id>.gecko-helper.
set -euo pipefail

OBJDIR="$1"
OUT="$2"
HOST_PLIST="$3"
GLUE="$(cd "$(dirname "$0")/../host-tauri/glue" && pwd)"

HOST_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$HOST_PLIST")"
HOST_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$HOST_PLIST")"
PLIST="$(mktemp -t gecko-helper-plist)"
trap 'rm -f "$PLIST"' EXIT
plutil -create xml1 "$PLIST"
plutil -insert CFBundleIdentifier -string "$HOST_ID.gecko-helper" "$PLIST"
plutil -insert CFBundleName -string "$HOST_NAME Web Content" "$PLIST"
plutil -insert NSCameraUsageDescription \
  -string "Websites you allow in $HOST_NAME's browser can use your camera." "$PLIST"
plutil -insert NSMicrophoneUsageDescription \
  -string "Websites you allow in $HOST_NAME's browser can use your microphone." "$PLIST"
plutil -insert NSLocationUsageDescription \
  -string "Websites you allow in $HOST_NAME's browser can see your location." "$PLIST"
# An unpackaged Gecko finds its source and object dirs in its main bundle's
# Info.plist, which for the helper is this one (see make-bundle.sh).
for key in MozillaDeveloperRepoPath MozillaDeveloperObjPath; do
  if value="$(/usr/libexec/PlistBuddy -c "Print :$key" "$HOST_PLIST" 2>/dev/null)"; then
    plutil -insert "$key" -string "$value" "$PLIST"
  fi
done

clang -fobjc-arc -fmodules -Wno-macro-redefined -O2 \
  -mmacosx-version-min=12.0 \
  -I "$OBJDIR/dist/include" -I "$GLUE" -I "$GLUE/helper" \
  "$GLUE/helper/gv_helper.m" "$GLUE/helper/gv_engine.m" "$GLUE/gv_channel.m" \
  -framework AppKit -framework QuartzCore \
  -Wl,-rpath,@executable_path \
  -Wl,-sectcreate,__TEXT,__info_plist,"$PLIST" \
  -o "$OUT"
