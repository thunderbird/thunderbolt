/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.geckoruntime;

import android.content.Intent;

/**
 * Tao's lifecycle bindings, which drive Tauri's event loop. The app's library defines them through
 * {@code tauri_runtime_gecko::android_binding!}; {@link GeckoTauriActivity} loads it first.
 */
final class Rust {
  private Rust() {}

  static native void onFirstActivityCreate();

  static native void onCreate(GeckoTauriActivity activity);

  static native void onStart(GeckoTauriActivity activity);

  static native void onResume(GeckoTauriActivity activity);

  static native void onPause(GeckoTauriActivity activity);

  static native void onStop(GeckoTauriActivity activity);

  static native void onDestroy(GeckoTauriActivity activity);

  static native void onWindowFocusChanged(GeckoTauriActivity activity, boolean focus);

  static native void onLowMemory();

  static native void onNewIntent(Intent intent);
}
