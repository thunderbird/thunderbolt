/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

package net.thunderbird.thunderbolt.geckoprobe;

import android.app.Activity;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import org.mozilla.gecko.EventDispatcher;
import org.mozilla.gecko.util.EventCallback;
import org.mozilla.gecko.util.GeckoBundle;
import org.mozilla.geckoview.AllowOrDeny;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoRuntimeSettings;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoView;

/**
 * Checks the Firefox fork's embedder messages on Android, with Java standing in
 * for Tauri: the app is served from https://tauri.localhost by this activity,
 * and its page reports each check back through window.ipc.postMessage. Results
 * go to logcat under the "GeckoProbe" tag.
 */
public class MainActivity extends Activity {
  private static final String TAG = "GeckoProbe";
  private static final String APP_HOST = "tauri.localhost";
  private static final String IPC_HOST = "ipc.localhost";
  private static final String APP_ORIGIN = "https://" + APP_HOST;
  private static final int LARGE_RESPONSE = 6 * 1024 * 1024;

  private static GeckoRuntime sRuntime;
  private GeckoSession mSession;

  @Override
  protected void onCreate(final Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    final GeckoView view = new GeckoView(this);
    setContentView(view);

    if (sRuntime == null) {
      sRuntime =
          GeckoRuntime.create(
              getApplicationContext(),
              new GeckoRuntimeSettings.Builder()
                  .consoleOutput(true)
                  .remoteDebuggingEnabled(true)
                  .build());
    }

    mSession = new GeckoSession();
    mSession.setNavigationDelegate(
        new GeckoSession.NavigationDelegate() {
          @Override
          public GeckoResult<AllowOrDeny> onLoadRequest(
              final GeckoSession session, final LoadRequest request) {
            final boolean allowed = isAppUrl(request.uri) || "about:blank".equals(request.uri);
            Log.i(TAG, (allowed ? "navigation allowed: " : "navigation refused: ") + request.uri);
            return GeckoResult.fromValue(allowed ? AllowOrDeny.ALLOW : AllowOrDeny.DENY);
          }
        });
    mSession
        .getEventDispatcher()
        .registerUiThreadListener(
            this::onEmbedderEvent,
            "GeckoView:Embedder:HostRequest",
            "GeckoView:Embedder:Message");
    mSession.open(sRuntime);
    view.setSession(mSession);

    setScripts();
    setHostsThenLoad(0);
  }

  @Override
  protected void onDestroy() {
    mSession.close();
    super.onDestroy();
  }

  private static boolean isAppUrl(final String url) {
    final Uri uri = Uri.parse(url);
    return "https".equals(uri.getScheme()) && APP_HOST.equals(uri.getHost());
  }

  private void setScripts() {
    final GeckoBundle script = new GeckoBundle(2);
    script.putString("script", "window.__probeInit = 'ran before page';");
    script.putBoolean("mainFrameOnly", true);
    final GeckoBundle message = new GeckoBundle(2);
    message.putStringArray("origins", new String[] {APP_ORIGIN});
    message.putBundleArray("scripts", new GeckoBundle[] {script});
    mSession.getEventDispatcher().dispatch("GeckoView:Embedder:SetScripts", message);
  }

  /**
   * SetHosts goes to the runtime, which registers its listener during startup, so retry until
   * Gecko is listening.
   */
  private void setHostsThenLoad(final int attempt) {
    final GeckoBundle message = new GeckoBundle(1);
    message.putStringArray("hosts", new String[] {APP_HOST, IPC_HOST});
    EventDispatcher.getInstance()
        .queryVoid("GeckoView:Embedder:SetHosts", message)
        .accept(
            unused -> {
              Log.i(TAG, "hosts set after " + attempt + " retries");
              mSession.loadUri(APP_ORIGIN + "/");
            },
            error -> {
              if (attempt > 50) {
                Log.e(TAG, "SetHosts failed", error);
                return;
              }
              new Handler(Looper.getMainLooper())
                  .postDelayed(() -> setHostsThenLoad(attempt + 1), 100);
            });
  }

  private void onEmbedderEvent(
      final String event, final GeckoBundle message, final EventCallback callback) {
    if ("GeckoView:Embedder:Message".equals(event)) {
      onMessage(message.getString("body"));
      return;
    }
    final String url = message.getString("url");
    final String method = message.getString("method");
    final byte[] body = message.getByteArray("body");
    Log.i(TAG, "host request " + method + " " + url + " (" + body.length + " bytes)");
    callback.sendSuccess(serve(Uri.parse(url), method, body));
  }

  private void onMessage(final String body) {
    if (body.startsWith("result:")) {
      Log.i(TAG, body);
    } else if (body.startsWith("ping:")) {
      final String reply = "pong: " + body.substring("ping:".length());
      eval("window.__probeReply(" + JSONObject.quote(reply) + ");");
    } else {
      Log.w(TAG, "unexpected message: " + body);
    }
  }

  private void eval(final String script) {
    final GeckoBundle message = new GeckoBundle(1);
    message.putString("script", script);
    mSession.getEventDispatcher().dispatch("GeckoView:Embedder:Eval", message);
  }

  private GeckoBundle serve(final Uri uri, final String method, final byte[] body) {
    if ("OPTIONS".equals(method)) {
      return response(204, "text/plain", new byte[0]);
    }
    final String path = uri.getPath() == null ? "/" : uri.getPath();
    if (APP_HOST.equals(uri.getHost())) {
      switch (path) {
        case "/":
          return response(200, "text/html", utf8(Page.HTML));
        case "/main.js":
          return response(200, "text/javascript", utf8(Page.SCRIPT));
        case "/bytes":
          return response(200, "application/octet-stream", pattern(LARGE_RESPONSE));
      }
    } else if (IPC_HOST.equals(uri.getHost()) && "/echo-length".equals(path)) {
      final boolean intact = java.util.Arrays.equals(body, pattern(body.length));
      return response(200, "text/plain", utf8(body.length + (intact ? " intact" : " corrupted")));
    }
    return response(404, "text/plain", utf8("not found"));
  }

  /** Bytes i % 251, so a dropped or shifted byte shows. */
  private static byte[] pattern(final int length) {
    final byte[] bytes = new byte[length];
    for (int i = 0; i < length; i++) {
      bytes[i] = (byte) (i % 251);
    }
    return bytes;
  }

  private static byte[] utf8(final String text) {
    return text.getBytes(StandardCharsets.UTF_8);
  }

  /** The fork takes Android bodies as base64 and headers as {name, value} bundles. */
  private static GeckoBundle response(final int status, final String type, final byte[] body) {
    final GeckoBundle[] headers = {
      header("Content-Type", type),
      header("Content-Security-Policy", Page.CSP),
      header("Access-Control-Allow-Origin", APP_ORIGIN),
      header("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
      header("Access-Control-Allow-Headers", "*"),
    };
    final GeckoBundle response = new GeckoBundle(3);
    response.putInt("status", status);
    response.putBundleArray("headers", headers);
    response.putString("body", Base64.encodeToString(body, Base64.NO_WRAP));
    return response;
  }

  private static GeckoBundle header(final String name, final String value) {
    final GeckoBundle header = new GeckoBundle(2);
    header.putString("name", name);
    header.putString("value", value);
    return header;
  }
}
