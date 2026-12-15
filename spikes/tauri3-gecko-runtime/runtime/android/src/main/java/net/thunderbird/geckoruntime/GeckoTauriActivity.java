/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.geckoruntime;

import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.widget.FrameLayout;
import androidx.appcompat.app.AppCompatActivity;
import app.tauri.plugin.PluginManager;

/**
 * The activity of a Tauri app on the Gecko runtime: what Wry's {@code WryActivity} and Tauri's
 * {@code TauriActivity} do together, with GeckoViews in place of the system WebView.
 *
 * <p>Subclasses name the Rust library that holds the app; it must call {@code
 * tauri_runtime_gecko::android_binding!}.
 */
public abstract class GeckoTauriActivity extends AppCompatActivity {
  private static final String ACTIVITY_ID_KEY = "__wryActivityId";
  private static boolean sStarted;

  private int mId;
  private FrameLayout mContainer;

  /** The Rust library to load, without its {@code lib} prefix and {@code .so} suffix. */
  protected abstract String rustLibrary();

  @Override
  protected void onCreate(final Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    System.loadLibrary(rustLibrary());
    mId = activityId(savedInstanceState);
    mContainer = new FrameLayout(this);
    setContentView(mContainer);
    GeckoBridge.attach(this);
    Rust.onCreate(this);
    if (!sStarted) {
      // Starts the app's main on tao's event loop thread.
      sStarted = true;
      Rust.onFirstActivityCreate();
    }
    PluginManager.INSTANCE.onCreate(this);
  }

  private int activityId(final Bundle savedInstanceState) {
    if (savedInstanceState != null && savedInstanceState.containsKey(ACTIVITY_ID_KEY)) {
      return savedInstanceState.getInt(ACTIVITY_ID_KEY);
    }
    final Bundle extras = getIntent().getExtras();
    if (extras != null && extras.containsKey(ACTIVITY_ID_KEY)) {
      return extras.getInt(ACTIVITY_ID_KEY);
    }
    return hashCode();
  }

  /** Where the sessions' GeckoViews go. */
  FrameLayout container() {
    return mContainer;
  }

  // Called by tao.
  public int getId() {
    return mId;
  }

  // Called by tao and the runtime's find_class: classes of the app's own.
  public Class<?> getAppClass(final String name) throws ClassNotFoundException {
    return Class.forName(name);
  }

  // Called by tao to open another activity.
  public int startActivity(final Class<?> activityClass) {
    final Intent intent = new Intent(this, activityClass);
    final int id = new java.util.Random().nextInt();
    intent.putExtra(ACTIVITY_ID_KEY, id);
    startActivity(intent);
    return id;
  }

  // Called by Tauri's mobile plugin code.
  public PluginManager getPluginManager() {
    return PluginManager.INSTANCE;
  }

  @Override
  protected void onSaveInstanceState(final Bundle outState) {
    super.onSaveInstanceState(outState);
    outState.putInt(ACTIVITY_ID_KEY, mId);
  }

  @Override
  protected void onStart() {
    super.onStart();
    Rust.onStart(this);
  }

  @Override
  protected void onRestart() {
    super.onRestart();
    PluginManager.INSTANCE.onRestart(this);
  }

  @Override
  protected void onResume() {
    super.onResume();
    Rust.onResume(this);
    PluginManager.INSTANCE.onResume(this);
  }

  @Override
  protected void onPause() {
    super.onPause();
    Rust.onPause(this);
    PluginManager.INSTANCE.onPause(this);
  }

  @Override
  protected void onStop() {
    super.onStop();
    Rust.onStop(this);
    PluginManager.INSTANCE.onStop(this);
  }

  @Override
  protected void onDestroy() {
    super.onDestroy();
    Rust.onDestroy(this);
    PluginManager.INSTANCE.onDestroy(this);
    GeckoBridge.detach(this);
  }

  @Override
  public void onWindowFocusChanged(final boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    Rust.onWindowFocusChanged(this, hasFocus);
  }

  @Override
  public void onLowMemory() {
    super.onLowMemory();
    Rust.onLowMemory();
  }

  @Override
  protected void onNewIntent(final Intent intent) {
    super.onNewIntent(intent);
    Rust.onNewIntent(intent);
    PluginManager.INSTANCE.onNewIntent(intent);
  }

  @Override
  public void onConfigurationChanged(final Configuration newConfig) {
    super.onConfigurationChanged(newConfig);
    PluginManager.INSTANCE.onConfigurationChanged(newConfig);
  }

  @Override
  @SuppressWarnings("deprecation")
  public void onBackPressed() {
    if (!GeckoBridge.goBackInMainSession()) {
      super.onBackPressed();
    }
  }
}
