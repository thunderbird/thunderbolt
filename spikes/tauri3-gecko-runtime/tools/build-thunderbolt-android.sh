#!/bin/bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Builds Thunderbolt for arm64 Android on the Gecko runtime: the frontend,
# src-tauri's library with the `gecko` feature, then the APK.
#
#   tools/build-thunderbolt-android.sh <firefox objdir>
#
# <firefox objdir> is the fork's Android objdir, after
# `./mach android archive-geckoview` (see android/README.md). Set
# SKIP_FRONTEND=1 to reuse dist/.
set -euo pipefail

objdir=$(cd "${1:?usage: tools/build-thunderbolt-android.sh <firefox objdir>}" && pwd)
here=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$here/../.." && pwd)
project=$here/thunderbolt/android

ndk=${ANDROID_NDK_HOME:-$(ls -d "$HOME"/Library/Android/sdk/ndk/* | sort -V | tail -1)}
bin=$ndk/toolchains/llvm/prebuilt/darwin-x86_64/bin
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$bin/aarch64-linux-android26-clang
export CC_aarch64_linux_android=$bin/aarch64-linux-android26-clang
export CXX_aarch64_linux_android=$bin/aarch64-linux-android26-clang++
export AR_aarch64_linux_android=$bin/llvm-ar
if [ -z "${JAVA_HOME:-}" ]; then
  JAVA_HOME=$(ls -d "$HOME"/.mozbuild/jdk/jdk-*/Contents/Home | tail -1)
  export JAVA_HOME
fi

if [ -z "${SKIP_FRONTEND:-}" ]; then
  (cd "$repo" && VITE_BROWSER_ENGINE=gecko bun run build)
fi

# tauri-build writes the plugin list (tauri.settings.gradle) into the project,
# and tauri its ProGuard rules (app/proguard-tauri.pro).
(cd "$repo/src-tauri" &&
  TAURI_ANDROID_PROJECT_PATH=$project TAURI_ANDROID_PACKAGE_UNESCAPED=net.thunderbird.thunderbolt cargo build --lib \
    --features gecko,custom-protocol --target aarch64-linux-android)

jni=$project/app/src/main/jniLibs/arm64-v8a
mkdir -p "$jni"
cp "$repo/src-tauri/target/aarch64-linux-android/debug/libthunderbolt_lib.so" "$jni/"

cd "$project"
./gradlew assembleDebug -PgeckoviewMaven="$objdir/gradle/maven"
echo "built $project/app/build/outputs/apk/debug/app-debug.apk"
