/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The Wry build's Android project: its resources and its own plugin
// (PlatformUtilsPlugin) are shared; its MainActivity extends Wry's activity.
val wryApp = "../../../../../src-tauri/gen/android/app/src/main"

android {
    namespace = "net.thunderbird.thunderbolt"
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        // Apart from the Wry build, so both can be installed.
        applicationId = "net.thunderbird.thunderbolt.gecko"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.0.0"
        ndk { abiFilters += "arm64-v8a" }
        manifestPlaceholders["usesCleartextTraffic"] = "true"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets["main"].res.srcDir("$wryApp/res")
    // libthunderbolt_lib.so, copied here by build-thunderbolt-android.sh.
    sourceSets["main"].jniLibs.directories += "src/main/jniLibs"
}

kotlin {
    compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 }
}

// The Wry project's sources but its MainActivity, which extends Wry's activity.
val wrySources = "build/generated/wry-sources"
val syncWrySources by tasks.registering(Sync::class) {
    from("$wryApp/java")
    exclude("**/MainActivity.kt")
    into(wrySources)
}
android.sourceSets["main"].kotlin.srcDir(wrySources)
tasks.named("preBuild") { dependsOn(syncWrySources) }

dependencies {
    implementation(project(":gecko-runtime"))
    implementation("com.google.android.material:material:1.13.0")
    // The version cargo locked; its repository holds only that one.
    implementation("rustls:rustls-platform-verifier:latest.release")
}

apply(from = "tauri.build.gradle.kts")
