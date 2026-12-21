#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Builds cli/vendor/libsqlite3.dylib for macOS arm64: a pinned SQLite that allows loading the PowerSync extension.
# bun:sqlite uses Apple's SQLite on macOS, which disables extension loading, so the CLI swaps this one in.
# Run once on a Mac before `bun run build:darwin-arm64` or running the database tests; release CI runs it too.
set -euo pipefail

sqlite_version="3.50.4"
sqlite_zip="sqlite-amalgamation-3500400"
sqlite_year="2025"
# SHA-256 of the zip, cross-checked against the SHA3-256 of sqlite3.c in the official 3.50.4 release log.
sqlite_sha256="1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032"

cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl -fsSL -o "$work/sqlite.zip" "https://www.sqlite.org/${sqlite_year}/${sqlite_zip}.zip"
echo "${sqlite_sha256}  $work/sqlite.zip" | shasum -a 256 -c -
unzip -q "$work/sqlite.zip" -d "$work"

mkdir -p vendor
# 13.0 is the oldest macOS Bun supports.
clang -dynamiclib -arch arm64 -mmacosx-version-min=13.0 -O2 \
  -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -install_name @rpath/libsqlite3.dylib \
  "$work/${sqlite_zip}/sqlite3.c" -o vendor/libsqlite3.dylib
# An ad-hoc signature is all arm64 dlopen needs.
codesign --force -s - vendor/libsqlite3.dylib
echo "built vendor/libsqlite3.dylib (SQLite ${sqlite_version})"
