# Android

Two steps toward the plan in [../ANDROID.md](../ANDROID.md): a bare Java probe
of the fork's embedder messages (M0), then `gecko-hello` on
`tauri-runtime-gecko`'s Android backend (M1–M2).

## Gecko Hello on the runtime

The same Tauri 3 app as on macOS, with the same Rust code, runs on an arm64
emulator (API 37):

| Check | Result |
| --- | --- |
| Origin | ✅ `https://tauri.localhost` |
| `invoke` | ✅ `pong: hello from Gecko` |
| Rust event | ✅ `"hello from Rust"` |
| 6 MB download | ✅ 6291456 bytes, intact |
| 5 MB upload | ✅ 5242880 bytes, intact, through the `ipc` custom protocol (blocker 4 in ANDROID.md) |
| CSP | ✅ `eval` and the external image blocked |
| Navigation guard | ✅ Refused, still on `https://tauri.localhost` |

The incognito child webview is left out on Android: child webviews are
desktop-only in Tauri, so `gecko-hello` skips it.

**Crash recovery** works: `adb shell am crash <pid>` on a content process
(`…:sandboxed_tab…`) reaches Rust as a crash, the app's
`on_web_content_process_terminate` handler reloads, and the page comes back
in a new process. A crash closes the session, so the reload reopens it,
sends its initialization scripts again, has the view take it again (or it
stays blank) and loads the last committed URL. A page can't crash itself:
`about:crashcontent` needs a privileged load, and the runtime's aren't.

### How it fits together

- **Rust** (`runtime/src/engine.rs`) holds what both platforms share:
  sessions, the custom scheme answers, the navigation and IPC handlers.
  `engine/macos.rs` talks to the glue as before; `engine/android.rs` calls
  static methods on `GeckoBridge` over JNI.
- **Java** (`runtime/android`, an Android library):
  - `GeckoTauriActivity` is the activity base class, in place of Tauri's
    `WryActivity`. It loads the app's library, forwards the lifecycle to tao
    and Tauri's `PluginManager`, and holds the sessions' views.
  - `GeckoBridge` owns the `GeckoRuntime` and one `GeckoSession` per
    webview, on the UI thread. It answers the fork's `GeckoView:Embedder:*`
    messages through Rust.
- **Threads:** tao runs Tauri's event loop on its own thread, and GeckoView
  needs the UI thread. Calls into Java post to the UI looper. Calls into Rust
  are queued onto the event loop. Navigation checks and host requests are
  answered asynchronously by ID.
- **Entry point:** `tauri_runtime_gecko::android_binding!(main)` replaces
  `tauri::mobile_entry_point`, which only knows Wry.
- **Loads from Rust** use `LOAD_FLAGS_EXTERNAL`, a null principal, as the
  macOS glue does. A plain `loadUri` gets the system principal, which can
  open `file:`, `chrome:` and privileged `about:` pages.
- **Scale factor:** tao reports 1.0 on Android (it never reads the display's
  configuration) next to sizes in physical pixels, so the runtime uses the
  activity's `DisplayMetrics.density` instead. Without it, views came out
  2.6× too large and pages laid out at 1087 CSS px wide.

### Build and run

```sh
tools/build-android.sh <firefox>/obj-gv-android-arm64
adb install -r app/android/app/build/outputs/apk/debug/app-debug.apk
adb logcat -s RustStdoutStderr GeckoRuntime
```

The script cross-compiles `libgecko_hello.so` with the NDK, copies it into
the Gradle project and runs `assembleDebug` against the fork's local Maven
repo and the Tauri crate's Android library. `app/android/local.properties`
points at the bootstrapped SDK (`~/.mozbuild/android-sdk-macosx`).

## Thunderbolt on the runtime

`src-tauri` with the `gecko` feature selects the runtime and its Android
binding. `thunderbolt/android` is its Gradle project, apart from the Wry one
in `src-tauri/gen/android`: GeckoView 164 needs compileSdk 37.2 and so AGP 9,
while the Wry build stays on AGP 8.5. It shares the Wry project's resources
and `PlatformUtilsPlugin`, and gets the plugin list the same way the Wry build
does: `tauri-build` writes `tauri.settings.gradle` into whatever project
`TAURI_ANDROID_PROJECT_PATH` names.

```sh
tools/build-thunderbolt-android.sh <firefox>/obj-gv-android-arm64
adb reverse tcp:8000 tcp:8000      # the dev backend, at localhost:8000
adb install -r thunderbolt/android/app/build/outputs/apk/debug/app-debug.apk
```

So far it boots to onboarding at phone size; config comes from the backend,
the PowerSync database opens on OPFS in the app's data directory, and the
Kotlin plugins (path, deep-link, haptics) answer. On a second launch the
search index is already there, so the database survives a force-stop. The
passkey plugin's Gradle file moved from `kotlinOptions` to `compilerOptions`,
as Tauri's own plugins have, since Kotlin 2.2+ rejects the former.

Native HTTPS (tauri-plugin-http, which search and the model providers go
through) verifies certificates with rustls-platform-verifier. On Android
that asks the system's trust store through JNI, and panics on the first
request unless the app hands it the JVM and context first, which nothing in
Tauri does. `src-tauri/src/android_tls.rs` does that from a setup hook, on
the UI thread. The verifier's Java half comes from a local Maven repository
in the `rustls-platform-verifier-android` crate, which
`thunderbolt/android/settings.gradle.kts` finds with `cargo metadata`. Over
the remote debugger, `plugin:http|fetch` gets 200 from example.com and
api.search.brave.com, and refuses expired.badssl.com and
self-signed.badssl.com. The Wry project in `src-tauri/gen/android` needs the
same Gradle repository and dependency (not done yet, and untested): it runs
the same initialization, but can't verify anything without the Java class.

## Embedder probe

`probe/` is a bare Android app (Java, no Tauri) on the Firefox fork's
GeckoView. It checks that the fork's embedder messages, written for GeckoView
for macOS, work on Android before any Rust runtime work starts. Java stands in
for Tauri: it serves the app from `https://tauri.localhost`, answers
`window.ipc.postMessage`, and evaluates scripts in the page. See
[../ANDROID.md](../ANDROID.md) for the plan this is the first step of.

### Result

All checks pass on an arm64 emulator (API 37), and again after a force-stop
and relaunch:

| Check | Result |
| --- | --- |
| App served from `https://tauri.localhost` by the activity (`GeckoView:Embedder:HostRequest`) | ✅ |
| Initialization script runs before the page's scripts (`SetScripts`) | ✅ |
| `ipc.postMessage` → Java → `Eval` back into the page | ✅ `pong: hello from Gecko` |
| 6 MB binary response | ✅ 6291456 bytes, intact |
| 5 MB binary request to `https://ipc.localhost` | ✅ 5242880 bytes, intact |
| CSP without `'unsafe-eval'` | ✅ `eval` blocked |
| Navigation guard (`NavigationDelegate.onLoadRequest` denies example.com) | ✅ The page stays put |
| Storage survives a restart | ✅ `localStorage` launch count 1 → 2, same origin |

### What the fork needed for Android

Two changes on top of the macOS ones, on the Firefox fork's
`thunderbolt/tauri3-gecko-runtime` branch:

- `GeckoSession.getEventDispatcher()` is public, so an app can send and
  answer the session's `GeckoView:Embedder:*` messages.
- `GeckoViewEmbedderHosts.sys.mjs` sends headers as `{name, value}` objects
  and takes response bodies as base64 on Android. Android's GeckoBundle
  conversion (`widget/android/jni/GeckoBundleUtils.cpp`,
  `widget/android/EventDispatcher.cpp`) refuses arrays of arrays, and turns a
  `Uint8Array` into a `byte[]` but not back. Boxing both in C++, as Apple's
  `EventDispatcher.mm` does, is the proper fix. It's left for later because
  any C++ change needs a full Android Gecko build instead of an artifact
  build.

Android's GeckoView already asks Java about every top-level load, so the
`CheckNavigation` message the macOS build needs isn't used here.

### Build and run

```sh
# In the Firefox checkout (one-time: Mozilla's JDK, SDK and NDK)
./mach --no-interactive bootstrap --no-system-changes \
  --application-choice=mobile_android_artifact_mode
MOZCONFIG=mozconfig-gv-android-arm64 ./mach build        # ~10 min, artifact build
MOZCONFIG=mozconfig-gv-android-arm64 ./mach android archive-geckoview

# Here, in probe/ (local.properties: sdk.dir=$HOME/.mozbuild/android-sdk-macosx)
JAVA_HOME=$HOME/.mozbuild/jdk/<jdk>/Contents/Home ./gradlew assembleDebug \
  -PgeckoviewMaven=<firefox>/obj-gv-android-arm64/gradle/maven
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb logcat -s GeckoProbe
```

`mozconfig-gv-android-arm64` is an artifact build for `aarch64-linux-android`
(Mozilla's prebuilt libxul with the tree's JavaScript and Java). Set
`geckoviewVersion` in `gradle.properties` to the version
`archive-geckoview` publishes. GeckoView 164 needs compileSdk 37.2, which
the bootstrapped SDK has.

On macOS, start the emulator outside any sandbox, or it gets no host GPU.
