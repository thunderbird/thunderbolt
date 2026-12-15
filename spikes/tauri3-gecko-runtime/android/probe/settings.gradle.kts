/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The GeckoView that `./mach android archive-geckoview` publishes from the
// Firefox fork's objdir (see ../README.md).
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

rootProject.name = "gecko-probe"
include(":app")
