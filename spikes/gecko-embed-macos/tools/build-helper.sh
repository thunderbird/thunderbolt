#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Build the Gecko helper (host-tauri/glue/helper): the process Gecko runs in,
# apart from the host. It goes next to XUL in the app's Contents/MacOS.
#
#   build-helper.sh <objdir> <out>
set -euo pipefail

OBJDIR="$1"
OUT="$2"
GLUE="$(cd "$(dirname "$0")/../host-tauri/glue" && pwd)"

clang -fobjc-arc -fmodules -Wno-macro-redefined -O2 \
  -mmacosx-version-min=12.0 \
  -I "$OBJDIR/dist/include" -I "$GLUE" -I "$GLUE/helper" \
  "$GLUE/helper/gv_helper.m" "$GLUE/helper/gv_engine.m" "$GLUE/gv_channel.m" \
  -framework AppKit -framework QuartzCore \
  -Wl,-rpath,@executable_path \
  -o "$OUT"
