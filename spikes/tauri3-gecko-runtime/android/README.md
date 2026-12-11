# Android: embedder probe

`probe/` is a bare Android app (Java, no Tauri) on the Firefox fork's
GeckoView. It checks that the fork's embedder messages, written for GeckoView
for macOS, work on Android before any Rust runtime work starts. Java stands in
for Tauri: it serves the app from `https://tauri.localhost`, answers
`window.ipc.postMessage`, and evaluates scripts in the page. See
[../ANDROID.md](../ANDROID.md) for the plan this is the first step of.

## Result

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

## What the fork needed for Android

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

## Build and run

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
