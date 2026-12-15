/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

plugins {
    id("com.android.application")
}

android {
    namespace = "net.thunderbird.thunderbolt.geckohello"
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        applicationId = "net.thunderbird.thunderbolt.geckohello"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.0.0"
        ndk { abiFilters += "arm64-v8a" }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // libgecko_hello.so, copied here by ../../../tools/build-android.sh.
    sourceSets["main"].jniLibs.directories += "src/main/jniLibs"
}

dependencies {
    implementation(project(":gecko-runtime"))
    implementation(project(":tauri-android"))
}
