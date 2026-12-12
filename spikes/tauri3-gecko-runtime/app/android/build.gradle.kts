/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

plugins {
    id("com.android.application") version "9.5.3" apply false
    id("com.android.library") version "9.5.3" apply false
    // Tauri's Android library is Kotlin and applies this plugin itself.
    id("org.jetbrains.kotlin.android") version "2.5.0" apply false
}
