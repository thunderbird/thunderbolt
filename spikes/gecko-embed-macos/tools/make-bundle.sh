#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Wrap a host executable in an app bundle laid out like Firefox's, so Gecko can
# find its runtime: Gecko derives the GRE as <executable>/../Resources on macOS.
# Binaries go in Contents/MacOS, the rest of dist/bin in Contents/Resources,
# all as symlinks so a Gecko rebuild needs no re-copy.
#
#   make-bundle.sh <objdir> <host-executable> <Info.plist> <Out.app>
set -euo pipefail

OBJDIR="$1"
EXE="$2"
PLIST="$3"
APP="$4"
BIN="$OBJDIR/dist/bin"
NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$PLIST")"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"

for entry in "$BIN"/*; do
  name="$(basename "$entry")"
  case "$name" in
    XUL | *.dylib | *.app | crashhelper | plugin-container)
      ln -s "$entry" "$APP/Contents/MacOS/$name" ;;
    *.framework)
      ln -s "$entry" "$APP/Contents/Frameworks/$name" ;;
    *)
      ln -s "$entry" "$APP/Contents/Resources/$name" ;;
  esac
done

cp "$PLIST" "$APP/Contents/Info.plist"
# Unpackaged (dev) builds: the content sandbox must also allow reads from the
# source and object dirs, because dist/bin entries are symlinks into them.
# Gecko reads both from Info.plist (nsMacUtilsImpl::GetRepoDir/GetObjDir).
SRCDIR="$(cd "$OBJDIR/.." && pwd)"
plutil -insert MozillaDeveloperRepoPath -string "$SRCDIR" "$APP/Contents/Info.plist"
plutil -insert MozillaDeveloperObjPath -string "$OBJDIR" "$APP/Contents/Info.plist"

cp "$EXE" "$APP/Contents/MacOS/$NAME"
echo "built $APP"
