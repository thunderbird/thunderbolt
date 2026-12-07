#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Run Thunderbolt's desktop dev build with Gecko as the in-app browser.
#
#   spikes/gecko-embed-macos/thunderbolt/dev.sh
#
# Same as `bun run tauri:dev:desktop`, plus the `gecko` cargo feature, a runner
# that puts the binary in a Gecko app bundle, and VITE_BROWSER_ENGINE=gecko so
# the preview pane opens Gecko sessions. GECKO_OBJDIR defaults to the release
# objdir.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
export GECKO_OBJDIR="${GECKO_OBJDIR:-$HOME/Websites/firefox/obj-gv-macos-release}"
export VITE_BROWSER_ENGINE=gecko

cd "$ROOT"
exec bun tauri dev --config src-tauri/tauri.dev.conf.json --features gecko --runner "$HERE/runner.sh" "$@"
