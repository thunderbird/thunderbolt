/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The Java half of the Gecko runtime. An app includes it as a Gradle project
// next to Tauri's own Android library (`:tauri-android`), and its activity
// extends net.thunderbird.geckoruntime.GeckoTauriActivity.
plugins {
    id("com.android.library")
}

val geckoviewVersion: String by project

android {
    namespace = "net.thunderbird.geckoruntime"
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    api("org.mozilla.geckoview:geckoview-default-omni:$geckoviewVersion")
    implementation(project(":tauri-android"))
    api("androidx.appcompat:appcompat:1.7.1")
}
