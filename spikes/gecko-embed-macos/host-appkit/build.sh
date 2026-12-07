#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Build the stage 2 AppKit host against a mobile/macos Gecko objdir and wrap it
# in GeckoViewHost.app (see tools/make-bundle.sh for the layout).
#
#   OBJDIR=~/Websites/firefox/obj-gv-macos ./build.sh && ./run.sh
set -euo pipefail

OBJDIR="${OBJDIR:-$HOME/Websites/firefox/obj-gv-macos}"
HERE="$(cd "$(dirname "$0")" && pwd)"
EXE="$OBJDIR/dist/host-appkit.bin"

clang -fobjc-arc -fmodules -Wall -Wno-macro-redefined \
  -I "$OBJDIR/dist/include" \
  "$HERE/main.m" \
  "$OBJDIR/dist/bin/XUL" \
  -Wl,-rpath,@executable_path \
  -framework AppKit \
  -o "$EXE"

"$HERE/../tools/make-bundle.sh" "$OBJDIR" "$EXE" "$HERE/Info.plist" \
  "$OBJDIR/dist/GeckoViewHost.app"
