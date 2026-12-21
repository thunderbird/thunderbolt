#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Compiles the CLI for one target: scripts/build-binary.sh <host|darwin-arm64|linux-x64|linux-arm64> <outfile> [bun build flags]
# Besides the CLI, the build embeds the database worker (a second entrypoint) and that target's native libraries,
# which src/db/native-assets.ts reads back from Bun.embeddedFiles. On macOS that includes vendor/libsqlite3.dylib,
# which scripts/build-sqlite.sh produces.
set -euo pipefail

cd "$(dirname "$0")/.."
target="$1"
outfile="$2"
shift 2

if [ "$target" = "host" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) target="darwin-arm64" ;;
    Linux-x86_64) target="linux-x64" ;;
    Linux-aarch64 | Linux-arm64) target="linux-arm64" ;;
    *) echo "unsupported host $(uname -s)-$(uname -m)" >&2; exit 1 ;;
  esac
fi

lib="node_modules/@powersync/node/lib"
case "$target" in
  darwin-arm64) libs=("$lib/libpowersync_aarch64.macos.dylib" "vendor/libsqlite3.dylib") ;;
  linux-x64) libs=("$lib/libpowersync_x64.linux.so") ;;
  linux-arm64) libs=("$lib/libpowersync_aarch64.linux.so") ;;
  *) echo "unknown target $target" >&2; exit 1 ;;
esac

if [ "$target" = "darwin-arm64" ] && [ ! -f vendor/libsqlite3.dylib ]; then
  echo "vendor/libsqlite3.dylib is missing; run cli/scripts/build-sqlite.sh first" >&2
  exit 1
fi

# better-sqlite3 is an optional import of @powersync/node that the node:sqlite worker never reaches.
exec bun build --compile --minify "$@" --target="bun-$target" --external better-sqlite3 \
  src/index.ts src/db/worker.ts "${libs[@]}" --outfile "$outfile"
