#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
set -eu

cd "$(dirname "$0")/../.."
unset CARGO_TARGET_DIR
id=net.thunderbird.thunderbolt
runtime=50
arch=$(flatpak --default-arch)
out=src-tauri/target/release/bundle/flatpak
mkdir -p "$out"
tmp=$(mktemp -d "$out/build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
app=$tmp/app

flatpak build-init "$app" "$id" org.gnome.Sdk org.gnome.Platform "$runtime"
bun install --frozen-lockfile
VITE_FLATPAK=true bun tauri build --no-bundle -- --locked
install -Dm755 src-tauri/target/release/thunderbolt "$app/files/bin/thunderbolt"
for size in 32 64 128 256; do
    icon="${size}x${size}"
    src=$icon
    if [ "$size" = 256 ]; then src=128x128@2x; fi
    install -Dm644 "src-tauri/icons/$src.png" "$app/files/share/icons/hicolor/$icon/apps/$id.png"
done
desktop="$app/files/share/applications/$id.desktop"
metainfo="$app/files/share/metainfo/$id.metainfo.xml"
install -Dm644 "scripts/flatpak/$id.desktop" "$desktop"
install -Dm644 "scripts/flatpak/$id.metainfo.xml" "$metainfo"
desktop-file-validate "$desktop"
appstreamcli validate --no-net "$metainfo"

# Catch host libraries and newer glibc symbols missing from the target runtime.
flatpak build --runtime "$app" ldd /app/bin/thunderbolt >"$tmp/deps" 2>&1 || {
    cat "$tmp/deps" >&2
    exit 1
}
if grep 'not found' "$tmp/deps" >&2; then exit 1; fi

flatpak build-finish --command=thunderbolt --share=network --socket=wayland \
    --socket=fallback-x11 --socket=pulseaudio --device=dri "$app"
flatpak build-export "$tmp/repo" "$app" stable
bundle="$id-$arch.flatpak"
flatpak build-bundle --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo \
    "$tmp/repo" "$tmp/$bundle" "$id" stable
mv "$tmp/$bundle" "$out/$bundle"
echo "Built $out/$bundle"
