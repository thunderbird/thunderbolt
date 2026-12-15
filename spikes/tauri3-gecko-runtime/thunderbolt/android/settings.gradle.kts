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

// The Java half of rustls-platform-verifier, which src-tauri's native HTTPS
// verifies certificates with (src-tauri/src/android_tls.rs). Its crate ships
// it as a Maven repository; cargo says where, for the locked version.
val rustlsPlatformVerifierMaven: String = run {
    val metadata = providers.exec {
        commandLine(
            "cargo", "metadata", "--format-version", "1",
            "--filter-platform", "aarch64-linux-android",
            "--manifest-path", file("../../../../src-tauri/Cargo.toml").path,
        )
    }.standardOutput.asText.get()
    @Suppress("UNCHECKED_CAST")
    val packages = (groovy.json.JsonSlurper().parseText(metadata) as Map<String, Any>)["packages"]
        as List<Map<String, Any>>
    val manifest = packages.first { it["name"] == "rustls-platform-verifier-android" }["manifest_path"]
    File(File(manifest as String).parentFile, "maven").path
}

dependencyResolutionManagement {
    repositories {
        maven { url = uri(geckoviewMaven) }
        maven {
            url = uri(rustlsPlatformVerifierMaven)
            // The POM says it's an AAR; listing the directory finds the version.
            metadataSources {
                mavenPom()
                artifact()
            }
        }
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
