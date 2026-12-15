/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The fork's GeckoView (`./mach android archive-geckoview`) and Tauri's own
// Android library, from the tauri crate's source (`mobile/android`). Pass both
// with -P; see ../../android/README.md.
val geckoviewMaven: String by settings
val tauriAndroidDir: String by settings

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

rootProject.name = "gecko-hello"
include(":app")
include(":gecko-runtime")
project(":gecko-runtime").projectDir = file("../../runtime/android")
include(":tauri-android")
project(":tauri-android").projectDir = file(tauriAndroidDir)
