#!/bin/bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Builds Gecko Hello for arm64 Android: the Rust library, then the APK.
#
#   tools/build-android.sh <firefox objdir>
#
# <firefox objdir> is the fork's Android objdir, after
# `./mach android archive-geckoview` (see android/README.md). Uses the NDK in
# $ANDROID_NDK_HOME (default: the newest in ~/Library/Android/sdk/ndk) and
# Mozilla's JDK from ~/.mozbuild/jdk unless JAVA_HOME is set.
set -euo pipefail

objdir=$(cd "${1:?usage: tools/build-android.sh <firefox objdir>}" && pwd)
here=$(cd "$(dirname "$0")/.." && pwd)

ndk=${ANDROID_NDK_HOME:-$(ls -d "$HOME"/Library/Android/sdk/ndk/* | sort -V | tail -1)}
bin=$ndk/toolchains/llvm/prebuilt/darwin-x86_64/bin
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$bin/aarch64-linux-android26-clang
export CC_aarch64_linux_android=$bin/aarch64-linux-android26-clang
export AR_aarch64_linux_android=$bin/llvm-ar
if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_HOME=$(ls -d "$HOME"/.mozbuild/jdk/jdk-*/Contents/Home | tail -1)
  export JAVA_HOME
fi

cargo build --manifest-path "$here/Cargo.toml" -p gecko-hello --lib \
  --target aarch64-linux-android

jni=$here/app/android/app/src/main/jniLibs/arm64-v8a
mkdir -p "$jni"
cp "$here/target/aarch64-linux-android/debug/libgecko_hello.so" "$jni/"

tauri_android=$(cargo metadata --manifest-path "$here/Cargo.toml" --format-version 1 |
  python3 -I -c 'import json, os, sys
for package in json.load(sys.stdin)["packages"]:
    if package["name"] == "tauri":
        print(os.path.join(os.path.dirname(package["manifest_path"]), "mobile", "android"))')

cd "$here/app/android"
./gradlew assembleDebug \
  -PgeckoviewMaven="$objdir/gradle/maven" \
  -PtauriAndroidDir="$tauri_android"
echo "built $here/app/android/app/build/outputs/apk/debug/app-debug.apk"
