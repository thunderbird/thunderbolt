#!/usr/bin/env bash

# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Wrap a host executable in an app bundle laid out like Firefox's, so Gecko can
# find its runtime: Gecko derives the GRE as <executable>/../Resources on macOS.
# Binaries go in Contents/MacOS, the rest of dist/bin in Contents/Resources.
# Contents/MacOS also gets gecko-helper (build-helper.sh), the process Gecko's
# parent runs in: the host starts it and never loads XUL itself.
#
#   make-bundle.sh <objdir> <host-executable> <Info.plist> <Out.app>
#
# By default the bundle is for development: unsigned, and every entry is a
# symlink into dist/bin so a Gecko rebuild needs no re-copy.
#
# SIGN=production or SIGN=developer makes a packaged bundle instead: the
# packaged runtime (dist/firefox, from `./mach package`) is copied in, and everything is signed inside-out with the hardened
# runtime, as Firefox's release signing does (taskcluster/config.yml,
# mac-signing). Gecko's helpers get Firefox's own entitlements
# (security/mac/hardenedruntime/<SIGN>/ in the Gecko checkout); the host gets
# entitlements/<SIGN>.plist next to its Info.plist, and gecko-helper gets
# entitlements/gecko-helper-<SIGN>.plist next to this script. "developer" adds what
# debuggers and test tools need (get-task-allow, DYLD_* variables).
#
# SIGN_IDENTITY is the codesign identity, ad hoc ("-") by default. Ad-hoc
# signatures carry no team ID, so library validation would stop every process
# from loading XUL; ad-hoc bundles therefore add disable-library-validation to
# each entitlement set. A Developer ID identity doesn't need it.
set -euo pipefail

# Absolute, because development bundles link to entries under it from inside the bundle.
OBJDIR="$(cd "$1" && pwd)"
EXE="$2"
PLIST="$3"
APP="$4"
SIGN="${SIGN:-}"
SIGN_IDENTITY="${SIGN_IDENTITY:--}"
BIN="$OBJDIR/dist/bin"
SRCDIR="$(cd "$OBJDIR/.." && pwd)"
TOOLS="$(cd "$(dirname "$0")" && pwd)"
NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$PLIST")"

case "$SIGN" in
  "" | developer | production) ;;
  *) echo "SIGN must be developer or production, not '$SIGN'" >&2; exit 1 ;;
esac

# A packaged bundle needs the packaged runtime (`./mach package`): Gecko only
# treats itself as packaged when the GRE holds omni.ja
# (mozilla::IsPackagedBuild), and an unpackaged Gecko insists on the
# MozillaDeveloper* paths a packaged bundle leaves out.
if [[ -n "$SIGN" ]]; then
  BIN="$OBJDIR/dist/firefox/GeckoView.app/Contents/MacOS"
  [[ -f "$BIN/omni.ja" ]] || { echo "no packaged runtime in $BIN: run ./mach package" >&2; exit 1; }
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"

# place <entry> <dir>: link it in for development, copy it (following the
# symlinks dist/bin is made of) for a packaged bundle.
place() {
  if [[ -z "$SIGN" ]]; then
    ln -s "$1" "$2/$(basename "$1")"
  else
    cp -RL "$1" "$2/"
  fi
}

# shipped <name>: whether a packaged bundle carries this runtime entry. This
# Gecko port has no package manifest, so `./mach package` copies all of
# dist/bin: test programs, test servers, xpcshell, and Firefox's updater, crash
# reporter UI and telemetry pinger, none of which an embedder runs. Keeping a
# list (rather than dropping known extras) means nothing new ships unreviewed;
# a missing entry fails loudly when Gecko starts.
shipped() {
  case "$1" in
    XUL | *.dylib | omni.ja | application.ini | platform.ini | dependentlibs.list | res) ;;
    ChannelPrefs | ChannelPrefs.framework) ;;
    plugin-container | plugin-container.app | crashhelper) ;;
    gpu-helper.app | media-plugin-helper.app | security-module-helper.app) ;;
    gmp-clearkey) ;;
    *) return 1 ;;
  esac
}

for entry in "$BIN"/*; do
  name="$(basename "$entry")"
  [[ -n "$SIGN" ]] && ! shipped "$name" && continue
  case "$name" in
    XUL | *.dylib | *.app | crashhelper | plugin-container)
      place "$entry" "$APP/Contents/MacOS" ;;
    *.framework)
      place "$entry" "$APP/Contents/Frameworks" ;;
    *)
      place "$entry" "$APP/Contents/Resources" ;;
  esac
done

cp "$PLIST" "$APP/Contents/Info.plist"
# The app icon, if the plist names one: the file of that name next to it.
ICON="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$PLIST" 2>/dev/null || true)"
if [[ -n "$ICON" ]]; then
  cp -L "$(dirname "$PLIST")/$ICON" "$APP/Contents/Resources/$ICON"
fi
cp "$EXE" "$APP/Contents/MacOS/$NAME"
if [[ -z "$SIGN" ]]; then
  # Unpackaged: the content sandbox must also allow reads from the source and
  # object dirs, because dist/bin entries are symlinks into them. Gecko reads
  # both from its main bundle's Info.plist (nsMacUtilsImpl::GetRepoDir and
  # GetObjDir), which for gecko-helper is the one embedded in it, so
  # build-helper.sh copies them from here. A packaged bundle leaves them out,
  # so content can't read the source tree.
  plutil -insert MozillaDeveloperRepoPath -string "$SRCDIR" "$APP/Contents/Info.plist"
  plutil -insert MozillaDeveloperObjPath -string "$OBJDIR" "$APP/Contents/Info.plist"
fi
# Gecko runs in this, not in the host (host-tauri/glue/helper).
"$TOOLS/build-helper.sh" "$OBJDIR" "$APP/Contents/MacOS/gecko-helper" "$APP/Contents/Info.plist"

if [[ -z "$SIGN" ]]; then
  echo "built $APP"
  exit 0
fi

GECKO_ENTITLEMENTS="$SRCDIR/security/mac/hardenedruntime/$SIGN"
HOST_ENTITLEMENTS="$(cd "$(dirname "$PLIST")" && pwd)/entitlements/$SIGN.plist"
[[ -f "$HOST_ENTITLEMENTS" ]] || { echo "missing $HOST_ENTITLEMENTS" >&2; exit 1; }
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

# entitlements <file or empty>: the path to sign with, adjusted for ad hoc.
entitlements() {
  if [[ "$SIGN_IDENTITY" != - ]]; then
    echo "$1"
    return
  fi
  local out
  out="$SCRATCH/$(basename "${1:-none}").$RANDOM.plist"
  if [[ -n "$1" ]]; then
    cp "$1" "$out"
  else
    plutil -create xml1 "$out"
  fi
  /usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.disable-library-validation bool true' \
    "$out" 2>/dev/null || true
  echo "$out"
}

# sign <path> [entitlements file] [more codesign arguments...]
sign() {
  local args=(--force --options runtime --sign "$SIGN_IDENTITY")
  [[ "$SIGN_IDENTITY" != - ]] && args+=(--timestamp)
  local file
  file="$(entitlements "${2:-}")"
  [[ -n "$file" ]] && args+=(--entitlements "$file")
  codesign "${args[@]}" "${@:3}" "$1"
}

is_macho() {
  file -b "$1" | grep -q '^Mach-O'
}

MACOS="$APP/Contents/MacOS"

# Inside-out: loose Mach-O files first, then the frameworks and helper apps
# that contain them, then the app.
while IFS= read -r -d '' file; do
  is_macho "$file" && sign "$file"
done < <(find "$APP/Contents/Resources" -type f -print0)
for lib in "$MACOS"/XUL "$MACOS"/*.dylib; do
  sign "$lib"
done
for framework in "$APP/Contents/Frameworks"/*.framework; do
  [[ -e "$framework" ]] && sign "$framework"
done

for helper in "$MACOS"/*.app; do
  name="$(basename "$helper" .app)"
  while IFS= read -r -d '' nested; do
    sign "$nested"
  done < <(find "$helper/Contents" -mindepth 2 \( -name '*.framework' -o -name '*.dylib' \) -prune -print0)
  case "$name" in
    plugin-container | media-plugin-helper | security-module-helper)
      sign "$helper" "$GECKO_ENTITLEMENTS/$name.xml" ;;
    *)
      # Firefox signs its other helpers (gpu-helper, crash reporter, updater)
      # with none in production and utility.xml for developers.
      if [[ "$SIGN" == developer ]]; then
        sign "$helper" "$GECKO_ENTITLEMENTS/utility.xml"
      else
        sign "$helper"
      fi ;;
  esac
done
sign "$MACOS/plugin-container" "$GECKO_ENTITLEMENTS/plugin-container.xml"
if [[ "$SIGN" == developer ]]; then
  sign "$MACOS/crashhelper" "$GECKO_ENTITLEMENTS/utility.xml"
else
  sign "$MACOS/crashhelper"
fi

# Only the host may start gecko-helper: a launch constraint on its parent
# (macOS 13+), so no other program can run it and borrow its entitlements. The
# constraint names the host by team and identifier; ad-hoc signatures have no
# team, and anyone can claim an ad-hoc identifier, so ad-hoc bundles go without.
TEAM="$(codesign -dv "$MACOS/XUL" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
if [[ -n "$TEAM" && "$TEAM" != "not set" ]]; then
  PARENT="$SCRATCH/gecko-helper-parent.plist"
  plutil -create xml1 "$PARENT"
  plutil -insert team-identifier -string "$TEAM" "$PARENT"
  plutil -insert signing-identifier \
    -string "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST")" "$PARENT"
  sign "$MACOS/gecko-helper" "$TOOLS/entitlements/gecko-helper-$SIGN.plist" \
    --launch-constraint-parent "$PARENT"
else
  echo "ad-hoc signature: gecko-helper gets no launch constraint" >&2
  sign "$MACOS/gecko-helper" "$TOOLS/entitlements/gecko-helper-$SIGN.plist"
fi

sign "$APP" "$HOST_ENTITLEMENTS"
codesign --verify --strict "$APP"
echo "built and signed ($SIGN, identity $SIGN_IDENTITY) $APP"
