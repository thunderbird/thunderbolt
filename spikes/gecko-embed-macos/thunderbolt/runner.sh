#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# `tauri dev --runner`: Tauri calls this in place of cargo. For `run`, build
# with cargo, wrap the binary in an app bundle next to the Gecko runtime (see
# tools/make-bundle.sh), and run that; everything else goes to cargo as is.
set -euo pipefail

if [[ "${1:-}" != run ]]; then
  exec cargo "$@"
fi
shift

cargo_args=()
app_args=()
while (($#)); do
  if [[ "$1" == -- ]]; then
    shift
    app_args=("$@")
    break
  fi
  cargo_args+=("$1")
  shift
done

HERE="$(cd "$(dirname "$0")" && pwd)"
cargo build "${cargo_args[@]}"

PROFILE=debug
for arg in "${cargo_args[@]}"; do
  [[ "$arg" == --release ]] && PROFILE=release
done
TARGET_DIR="${CARGO_TARGET_DIR:-$(pwd)/target}"
APP="$GECKO_OBJDIR/dist/ThunderboltGecko.app"

"$HERE/../tools/make-bundle.sh" "$GECKO_OBJDIR" "$TARGET_DIR/$PROFILE/thunderbolt" "$HERE/Info.plist" "$APP"
exec "$APP/Contents/MacOS/thunderbolt" ${app_args[@]+"${app_args[@]}"}
