/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.geckoruntime;

import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.mozilla.gecko.EventDispatcher;
import org.mozilla.gecko.util.EventCallback;
import org.mozilla.geckoview.AllowOrDeny;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoRuntimeSettings;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSessionSettings;
import org.mozilla.geckoview.GeckoView;
import org.mozilla.geckoview.WebRequestError;
import org.mozilla.gecko.util.GeckoBundle;

/**
 * The Android half of the Gecko runtime's engine ({@code src/engine/android.rs}).
 *
 * <p>Rust calls the public static methods from the event loop thread; they post to the UI thread,
 * where GeckoView lives. What sessions report goes back through the {@code native} methods, which
 * post it to the event loop. A session is known to both sides by the handle {@link #open} returns.
 *
 * <p>App sessions serve the app's hosts (the fork's {@code GeckoView:Embedder:HostRequest}), get
 * {@code window.ipc.postMessage} and initialization scripts. Web sessions are private, and answer
 * none of those messages, so their pages can't reach the app's hosts or IPC.
 */
public final class GeckoBridge {
  private static final String TAG = "GeckoRuntime";

  private GeckoBridge() {}

  private static final Handler sUi = new Handler(Looper.getMainLooper());
  private static final AtomicLong sNextId = new AtomicLong(1);
  private static final Map<String, EventCallback> sHostRequests = new ConcurrentHashMap<>();

  // UI thread only.
  private static GeckoTauriActivity sActivity;
  private static GeckoRuntime sRuntime;
  private static String[] sHosts = new String[0];
  private static boolean sHostsSet;
  private static final List<Runnable> sAfterHosts = new ArrayList<>();
  private static final Map<Long, Entry> sSessions = new HashMap<>();
  private static final Map<Long, GeckoResult<AllowOrDeny>> sNavigations = new HashMap<>();
  private static long sMainSession;

  /** A session and the view showing it. UI thread only. */
  private static final class Entry {
    final long handle;
    final boolean web;
    final GeckoSession session;
    GeckoView view;
    /** Logical points; null fills the activity. */
    double[] frame;
    boolean hidden;
    boolean canGoBack;
    /** The last committed location, what a reload after a crash loads. */
    String url;
    /** The latest initialization scripts, which a reopened session needs again. */
    String scriptsJson;

    Entry(final long handle, final boolean web, final GeckoSession session, final String url) {
      this.handle = handle;
      this.web = web;
      this.session = session;
      this.url = url;
    }
  }

  // Reports to Rust, on the UI thread.
  static native void onEvent(long handle, String kind, String value);

  static native void onMessage(long handle, String body, String url);

  static native void onNavigation(long handle, long requestId, String url);

  static native void onHostRequest(
      long handle,
      String requestId,
      String url,
      String method,
      String[] headerNames,
      String[] headerValues,
      byte[] body);

  static native void runTask(long pointer);

  // From the activity.

  static void attach(final GeckoTauriActivity activity) {
    sActivity = activity;
    // A recreated activity shows the sessions the runtime still holds.
    for (final Entry entry : sSessions.values()) {
      if (entry.view != null) {
        ((ViewGroup) entry.view.getParent()).removeView(entry.view);
      }
      entry.view = null;
      show(entry);
    }
  }

  static void detach(final GeckoTauriActivity activity) {
    if (sActivity == activity) {
      sActivity = null;
    }
  }

  /** Goes back in the app's main session, if it can; for the back button. */
  static boolean goBackInMainSession() {
    final Entry entry = sSessions.get(sMainSession);
    if (entry == null || !entry.canGoBack) {
      return false;
    }
    entry.session.goBack();
    return true;
  }

  // From Rust, on any thread.

  public static void init(final String[] hosts) {
    sUi.post(() -> sHosts = hosts);
  }

  public static void runOnUi(final long pointer) {
    sUi.post(() -> runTask(pointer));
  }

  public static long open(final boolean web, final String url, final String scriptsJson) {
    final long handle = sNextId.getAndIncrement();
    sUi.post(() -> openOnUi(handle, web, url, scriptsJson));
    return handle;
  }

  public static void setScripts(final long handle, final String scriptsJson) {
    onSession(handle, entry -> setScriptsOnUi(entry, scriptsJson));
  }

  public static void eval(final long handle, final String script) {
    onSession(
        handle,
        entry -> {
          final GeckoBundle message = new GeckoBundle(1);
          message.putString("script", script);
          entry.session.getEventDispatcher().dispatch("GeckoView:Embedder:Eval", message);
        });
  }

  public static void load(final long handle, final String url) {
    onSession(handle, entry -> loadFromHost(entry.session, url));
  }

  public static void setFrame(
      final long handle, final double x, final double y, final double width, final double height) {
    onSession(
        handle,
        entry -> {
          entry.frame = new double[] {x, y, width, height};
          layout(entry);
        });
  }

  public static void setHidden(final long handle, final boolean hidden) {
    onSession(
        handle,
        entry -> {
          entry.hidden = hidden;
          if (entry.view != null) {
            entry.view.setVisibility(hidden ? View.GONE : View.VISIBLE);
          }
        });
  }

  public static void goBack(final long handle) {
    onSession(handle, entry -> entry.session.goBack());
  }

  public static void goForward(final long handle) {
    onSession(handle, entry -> entry.session.goForward());
  }

  public static void reload(final long handle) {
    onSession(
        handle,
        entry -> {
          if (entry.session.isOpen()) {
            entry.session.reload();
            return;
          }
          // A crash closes the session, and Tauri's answer to one is a reload. The
          // reopened session starts with no history and no scripts, and the view
          // needs to take it again to get a new display.
          if (entry.view != null) {
            entry.view.releaseSession();
          }
          entry.session.open(runtime());
          if (entry.view != null) {
            entry.view.setSession(entry.session);
          }
          if (entry.scriptsJson != null) {
            setScriptsOnUi(entry, entry.scriptsJson);
          }
          loadFromHost(entry.session, entry.url);
        });
  }

  public static void stop(final long handle) {
    onSession(handle, entry -> entry.session.stop());
  }

  public static void close(final long handle) {
    sUi.post(
        () -> {
          final Entry entry = sSessions.remove(handle);
          if (entry == null) {
            return;
          }
          if (entry.view != null) {
            entry.view.releaseSession();
            ((ViewGroup) entry.view.getParent()).removeView(entry.view);
          }
          entry.session.close();
        });
  }

  public static void navigationReply(final long requestId, final boolean allow) {
    sUi.post(
        () -> {
          final GeckoResult<AllowOrDeny> result = sNavigations.remove(requestId);
          if (result != null) {
            result.complete(allow ? AllowOrDeny.ALLOW : AllowOrDeny.DENY);
          }
        });
  }

  /**
   * Answers a host request. Status 0 fails it. The fork takes Android bodies as base64 and headers
   * as {name, value} bundles (GeckoViewEmbedderHosts.sys.mjs).
   */
  public static void hostReply(
      final String requestId,
      final int status,
      final String[] headerNames,
      final String[] headerValues,
      final byte[] body) {
    final EventCallback callback = sHostRequests.remove(requestId);
    if (callback == null) {
      return;
    }
    if (status == 0) {
      callback.sendError("the app has no answer");
      return;
    }
    final GeckoBundle[] headers = new GeckoBundle[headerNames.length];
    for (int i = 0; i < headers.length; i++) {
      headers[i] = new GeckoBundle(2);
      headers[i].putString("name", headerNames[i]);
      headers[i].putString("value", headerValues[i]);
    }
    final GeckoBundle response = new GeckoBundle(3);
    response.putInt("status", status);
    response.putBundleArray("headers", headers);
    response.putString("body", Base64.encodeToString(body, Base64.NO_WRAP));
    callback.sendSuccess(response);
  }

  // UI thread.

  private interface SessionWork {
    void run(Entry entry);
  }

  private static void onSession(final long handle, final SessionWork work) {
    sUi.post(
        () -> {
          final Entry entry = sSessions.get(handle);
          if (entry != null) {
            work.run(entry);
          }
        });
  }

  private static GeckoRuntime runtime() {
    if (sRuntime == null) {
      sRuntime =
          GeckoRuntime.create(
              sActivity.getApplicationContext(),
              new GeckoRuntimeSettings.Builder()
                  .consoleOutput(true)
                  .remoteDebuggingEnabled(true)
                  .build());
      setHosts(0);
    }
    return sRuntime;
  }

  /**
   * SetHosts goes to the runtime, whose listener Gecko registers during startup, so retry until it
   * is listening. App sessions load once it is in place.
   */
  private static void setHosts(final int attempt) {
    final GeckoBundle message = new GeckoBundle(1);
    message.putStringArray("hosts", sHosts);
    EventDispatcher.getInstance()
        .queryVoid("GeckoView:Embedder:SetHosts", message)
        .accept(
            unused -> {
              sHostsSet = true;
              for (final Runnable work : sAfterHosts) {
                work.run();
              }
              sAfterHosts.clear();
            },
            error -> {
              if (attempt > 100) {
                Log.e(TAG, "Gecko never took the app's hosts", error);
                return;
              }
              sUi.postDelayed(() -> setHosts(attempt + 1), 50);
            });
  }

  private static void afterHosts(final Runnable work) {
    if (sHostsSet) {
      work.run();
    } else {
      sAfterHosts.add(work);
    }
  }

  private static void openOnUi(
      final long handle, final boolean web, final String url, final String scriptsJson) {
    final GeckoSession session =
        web
            ? new GeckoSession(new GeckoSessionSettings.Builder().usePrivateMode(true).build())
            : new GeckoSession();
    final Entry entry = new Entry(handle, web, session, url);
    sSessions.put(handle, entry);
    if (!web && sMainSession == 0) {
      sMainSession = handle;
    }
    setDelegates(entry);
    if (!web) {
      session
          .getEventDispatcher()
          .registerUiThreadListener(
              (event, message, callback) -> onEmbedderEvent(handle, event, message, callback),
              "GeckoView:Embedder:HostRequest",
              "GeckoView:Embedder:Message");
    }
    session.open(runtime());
    if (!web) {
      setScriptsOnUi(entry, scriptsJson);
    }
    show(entry);
    if (web) {
      loadFromHost(session, url);
    } else {
      afterHosts(() -> loadFromHost(session, url));
    }
  }

  /**
   * Loads `url` as a link from outside the browser: a null principal and only
   * CORS-safelisted headers, as the macOS glue does. A plain loadUri would give
   * the load the system principal, which can open file:, chrome: and about: pages.
   */
  private static void loadFromHost(final GeckoSession session, final String url) {
    session.load(
        new GeckoSession.Loader()
            .uri(url)
            .flags(GeckoSession.LOAD_FLAGS_EXTERNAL)
            .headerFilter(GeckoSession.HEADER_FILTER_CORS_SAFELISTED));
  }

  private static void show(final Entry entry) {
    if (sActivity == null || entry.view != null) {
      return;
    }
    entry.view = new GeckoView(sActivity);
    entry.view.setSession(entry.session);
    entry.view.setVisibility(entry.hidden ? View.GONE : View.VISIBLE);
    sActivity.container().addView(entry.view);
    layout(entry);
  }

  /** Places the view at its frame (logical points), or fills the activity without one. */
  private static void layout(final Entry entry) {
    if (entry.view == null) {
      return;
    }
    final double[] frame = entry.frame;
    final FrameLayout.LayoutParams params;
    if (frame == null || frame[2] <= 0 || frame[3] <= 0) {
      params =
          new FrameLayout.LayoutParams(
              ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    } else {
      final float density = sActivity.getResources().getDisplayMetrics().density;
      params =
          new FrameLayout.LayoutParams(
              (int) Math.round(frame[2] * density), (int) Math.round(frame[3] * density));
      params.leftMargin = (int) Math.round(frame[0] * density);
      params.topMargin = (int) Math.round(frame[1] * density);
    }
    entry.view.setLayoutParams(params);
  }

  private static void setScriptsOnUi(final Entry entry, final String scriptsJson) {
    entry.scriptsJson = scriptsJson;
    try {
      final JSONObject json = new JSONObject(scriptsJson);
      final JSONArray origins = json.getJSONArray("origins");
      final JSONArray scripts = json.getJSONArray("scripts");
      final String[] originList = new String[origins.length()];
      for (int i = 0; i < originList.length; i++) {
        originList[i] = origins.getString(i);
      }
      final GeckoBundle[] scriptList = new GeckoBundle[scripts.length()];
      for (int i = 0; i < scriptList.length; i++) {
        final JSONObject script = scripts.getJSONObject(i);
        scriptList[i] = new GeckoBundle(2);
        scriptList[i].putString("script", script.getString("script"));
        scriptList[i].putBoolean("mainFrameOnly", script.getBoolean("mainFrameOnly"));
      }
      final GeckoBundle message = new GeckoBundle(2);
      message.putStringArray("origins", originList);
      message.putBundleArray("scripts", scriptList);
      entry.session.getEventDispatcher().dispatch("GeckoView:Embedder:SetScripts", message);
    } catch (final JSONException error) {
      Log.e(TAG, "malformed initialization scripts", error);
    }
  }

  private static void onEmbedderEvent(
      final long handle,
      final String event,
      final GeckoBundle message,
      final EventCallback callback) {
    if ("GeckoView:Embedder:Message".equals(event)) {
      onMessage(handle, message.getString("body"), message.getString("url"));
      return;
    }
    final String requestId = Long.toString(sNextId.getAndIncrement());
    final GeckoBundle[] found = message.getBundleArray("headers");
    final GeckoBundle[] headers = found != null ? found : new GeckoBundle[0];
    final String[] names = new String[headers.length];
    final String[] values = new String[headers.length];
    for (int i = 0; i < headers.length; i++) {
      names[i] = headers[i].getString("name");
      values[i] = headers[i].getString("value");
    }
    sHostRequests.put(requestId, callback);
    onHostRequest(
        handle,
        requestId,
        message.getString("url"),
        message.getString("method"),
        names,
        values,
        message.getByteArray("body"));
  }

  private static boolean isHttp(final String url) {
    return url.startsWith("http://") || url.startsWith("https://");
  }

  private static void setDelegates(final Entry entry) {
    final long handle = entry.handle;
    entry.session.setNavigationDelegate(
        new GeckoSession.NavigationDelegate() {
          @Override
          public GeckoResult<AllowOrDeny> onLoadRequest(
              final GeckoSession session, final LoadRequest request) {
            // As on macOS, only http(s) top-level loads are the app's to refuse.
            if (!isHttp(request.uri)) {
              return GeckoResult.allow();
            }
            final long requestId = sNextId.getAndIncrement();
            final GeckoResult<AllowOrDeny> result = new GeckoResult<>();
            sNavigations.put(requestId, result);
            onNavigation(handle, requestId, request.uri);
            return result;
          }

          @Override
          public void onLocationChange(
              final GeckoSession session,
              final String url,
              final java.util.List<GeckoSession.PermissionDelegate.ContentPermission> perms,
              final Boolean hasUserGesture) {
            if (url != null) {
              entry.url = url;
              onEvent(handle, "location", url);
            }
          }

          @Override
          public void onCanGoBack(final GeckoSession session, final boolean canGoBack) {
            entry.canGoBack = canGoBack;
            onEvent(handle, "cangoback", Boolean.toString(canGoBack));
          }

          @Override
          public void onCanGoForward(final GeckoSession session, final boolean canGoForward) {
            onEvent(handle, "cangoforward", Boolean.toString(canGoForward));
          }

          @Override
          public GeckoResult<GeckoSession> onNewSession(
              final GeckoSession session, final String uri) {
            onEvent(handle, "newtab", uri);
            return null;
          }

          @Override
          public GeckoResult<String> onLoadError(
              final GeckoSession session, final String uri, final WebRequestError error) {
            final JSONObject value = new JSONObject();
            try {
              value.put("error", error.category + ":" + error.code);
              value.put("url", uri);
            } catch (final JSONException unused) {
              // Unreachable: the keys are fixed and the values plain.
            }
            onEvent(handle, "loaderror", value.toString());
            return null;
          }
        });
    entry.session.setProgressDelegate(
        new GeckoSession.ProgressDelegate() {
          @Override
          public void onPageStart(final GeckoSession session, final String url) {
            onEvent(handle, "pagestart", url);
          }

          @Override
          public void onPageStop(final GeckoSession session, final boolean success) {
            onEvent(handle, "pagestop", "");
          }

          @Override
          public void onProgressChange(final GeckoSession session, final int progress) {
            onEvent(handle, "progress", Integer.toString(progress));
          }

          @Override
          public void onSecurityChange(
              final GeckoSession session, final SecurityInformation securityInfo) {
            onEvent(handle, "security", securityInfo.isSecure ? "secure" : "insecure");
          }
        });
    entry.session.setContentDelegate(
        new GeckoSession.ContentDelegate() {
          @Override
          public void onTitleChange(final GeckoSession session, final String title) {
            onEvent(handle, "title", title == null ? "" : title);
          }

          @Override
          public void onCrash(final GeckoSession session) {
            onEvent(handle, "crash", "");
          }

          @Override
          public void onKill(final GeckoSession session) {
            onEvent(handle, "crash", "");
          }
        });
  }
}
