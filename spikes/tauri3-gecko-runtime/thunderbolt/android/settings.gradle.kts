/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Thunderbolt on the Gecko runtime. The fork's GeckoView comes from
// geckoviewMaven (-P, see ../../tools/build-thunderbolt-android.sh).
val geckoviewMaven: String by settings

pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        maven { url = uri(geckoviewMaven) }
        google()
        mavenCentral()
    }
}

rootProject.name = "thunderbolt-gecko"
include(":app")
include(":gecko-runtime")
project(":gecko-runtime").projectDir = file("../../runtime/android")
// Tauri's Android library and each plugin's, as the Wry build gets them:
// tauri-build writes this file when TAURI_ANDROID_PROJECT_PATH points here.
apply(from = "tauri.settings.gradle")
