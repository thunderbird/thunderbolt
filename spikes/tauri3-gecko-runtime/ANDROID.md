# Scope: a Gecko runtime for Thunderbolt on Android

This scopes a follow-up spike: run Thunderbolt's Android app on GeckoView
instead of the system WebView. It draws on the one public attempt,
[tauri-geckoview-template](https://github.com/shittim-plana/tauri-geckoview-template),
and on what the macOS spike in this directory already proved.

**Status:** M0–M2 are done and M3 is under way. `tauri-runtime-gecko` has an
Android backend: `gecko-hello` passes all its checks on an arm64 emulator,
crash recovery included, and Thunderbolt itself boots on it to onboarding,
with its database surviving a restart and native HTTPS working. It runs on
a Tauri branch with one added runtime method (blocker 4), pulled in with
`[patch.crates-io]`. Sign-in and sync are next. See
[android/README.md](android/README.md).

## Why bother

- One engine on every Android device, instead of whatever WebView version
  the phone has.
- The same engine as the desktop Gecko build, so one set of web-platform
  behavior to test.
- Google blocks some OAuth flows in embedded system WebViews; GeckoView is a
  full browser engine (the template's main motivation).

The cost is APK size: GeckoView adds about 170 MB per ABI (the template's
figure for arm64), against a few MB for the system WebView.

## Approach A: the template's overlay

The template keeps Tauri's Wry runtime and lays GeckoView over it:

1. `MainActivity` still extends `TauriActivity`, so Wry creates its system
   WebView, which stays hidden behind GeckoView.
2. `AssetServer.kt` serves the frontend from `127.0.0.1` on a port the OS picks
   (`ServerSocket(0, …)`), and GeckoView loads `http://localhost:<port>/`.
3. A built-in WebExtension injects `window.ipc.postMessage` into every page
   (`"matches": ["<all_urls>"]`, `all_frames: true`). Messages go through
   `sendNativeMessage` to a Kotlin `MessageDelegate`, which calls
   `Rust.ipc("main", url, payload)`.

It is a useful proof that GeckoView runs in a Tauri APK, but it can't carry
Thunderbolt as it stands:

| Problem | Effect on Thunderbolt |
| --- | --- |
| Tauri answers through the WebView it created. Replies and events are evaluated in the hidden system WebView, not in Gecko. | `invoke` never resolves in the visible page, and `emit` never arrives. The macOS spike's main work was this return trip. |
| Two engines run at once. | Double the memory, and the system WebView still has to exist. |
| A new port each launch is a new origin. | IndexedDB, OPFS and localStorage are keyed by origin, so PowerSync's database, the E2E keys and the session are lost on every restart. |
| IPC is offered to every URL and frame. | Any page the app shows (link previews, OAuth pages, embedded frames) can call Tauri commands. On desktop the IPC host answers only the app's own origin. |
| No CSP, navigation guard or custom protocols. | Tauri's asset protocol, the CSP header and `on_navigation` don't apply to pages GeckoView loads from the local server. |
| `onWebViewCreate` and Kotlin plugins receive the hidden `android.webkit.WebView`. | `MainActivity.kt`'s fix that stops the page scrolling when the keyboard opens acts on the wrong view, as would any plugin that touches the WebView. |
| Cookies are stubbed. | `getCookies()` returns empty, per the template's README. |

Patching each of these inside the overlay leads to approach B anyway.

## Approach B (recommended): a Gecko runtime backend for Android

Do on Android what this spike does on macOS: Gecko is the runtime, and there
is no system WebView.

- **Rust side:** extend `tauri-runtime-gecko` with an Android backend. The
  `Runtime`/`WebviewDispatch` code stays shared; the platform layer talks to a
  Kotlin `GeckoSession` over JNI instead of to the macOS glue over a socket.
- **Embedder code:** the Firefox fork's changes for macOS are mostly in
  `mobile/shared` (the `GeckoViewEmbedder*` actors and modules,
  `GeckoViewEmbedderHosts.sys.mjs`, the content delegates, `geckoview.js`),
  which Android GeckoView loads too. App hosts (`https://tauri.localhost`,
  `https://ipc.localhost`), the navigation check, initialization scripts and
  `eval_script` should therefore carry over, with a Java/Kotlin
  `GeckoSession` delegate in place of the Objective-C one. Untested.
- **Stable origin:** serve the app from `https://tauri.localhost` through the
  embedder's host override, as on macOS, so storage persists. No local server.
- **IPC only for the app's hosts**, as on desktop. Untrusted pages (the
  preview pane) run in a separate private session.

### Blockers to clear first

1. ~~**Tauri's Android entry point is tied to Wry.**~~ Done as Tauri intends:
   `tauri::mobile_entry_point` expands to `::tauri_runtime_wry::android_binding!`,
   and Tauri exposes `handle_android_plugin_response` and `send_channel_data`
   so other runtimes can write their own binding. The runtime's is
   `tauri_runtime_gecko::android_binding!`: tao's activity binding plus those
   two callbacks.
2. **Tauri's Kotlin plugin API passes `android.webkit.WebView`**
   (`Plugin.load(webView)`, `PluginManager.onWebViewCreated`). Tauri's own
   plugins (`app`, `path`) load with a null WebView and work. Plugins that
   use the view need a Gecko-aware path; M4 audits them.
3. ~~**Building the fork's GeckoView AAR.**~~ Done: an artifact build takes
   about 10 minutes, and `mach android archive-geckoview` publishes it to a
   local Maven repo (see [android/README.md](android/README.md)).
4. **Tauri decides the IPC transport by OS, not by runtime.** Patched:
   `scripts/ipc-protocol.js` sent invokes through `postMessage` whenever
   `osName === 'android'`, because the system WebView can't read request
   bodies, so raw binary arguments arrived as JSON. The branch
   `thunderbolt/runtime-custom-protocol-ipc` on
   [rdeprey/tauri](https://github.com/rdeprey/tauri) adds
   `RuntimeHandle::custom_protocol_ipc` (default: false on Android), which the
   script now asks; the Gecko runtime answers true. Both workspaces pull it in
   with `[patch.crates-io]` until Tauri ships it. Not proposed upstream yet.

## Milestones

| | Goal | Done when |
| --- | --- | --- |
| M0 ✅ | Fork AAR | The fork builds as a GeckoView AAR, and a bare Android app shows a page with it. The probe also passes the embedder checks. |
| M1 ✅ | Stable-origin app host | `https://tauri.localhost/` serves the frontend from Rust's asset handler through the embedder host override. |
| M2 ✅ | Tauri round trip | The `gecko-hello` checks from the macOS README pass on Android: `invoke`, a Rust event, large binary bodies, CSP, the navigation handler, crash recovery. |
| M3 ◐ | Thunderbolt boots | Sign-in works, PowerSync syncs, and the database and keys survive a force-stop and relaunch. |
| M4 | Plugin audit | Each Android plugin works or has a plan: haptics, deep-link, fs, passkey, opener, os, process, store, `PlatformUtilsPlugin`, and `MainActivity.kt`'s keyboard scroll lock. |
| M5 | Preview pane | Link previews open in a private session under the navigation guard. |

Measure along the way, against the current system-WebView build on the same
device:

- APK and installed size, per ABI;
- cold start to first paint;
- memory with a long chat open;
- scrolling and typing smoothness on a mid-range phone.

## Risks

- **Size.** About 170 MB per ABI before trimming. Split APKs or app bundles
  keep each download to one ABI, but it remains a large app.
- **Upstream churn.** Tauri 3 is alpha, and its mobile runtime interface is
  less settled than desktop's. A private entry point may break between
  alphas.
- **Fork maintenance.** The embedder patches have to be rebased onto every
  GeckoView release Thunderbolt ships, on both platforms.
- **Accessibility.** GeckoView has TalkBack support, but it must be checked
  with Thunderbolt's UI.
- **Play Store review.** Shipping a full browser engine is allowed (Firefox
  does), but it adds to security-update obligations: Gecko CVEs become
  Thunderbolt releases.

## Not in scope

- iOS: Apple allows other engines only for browser apps and in-app browsing
  of web content, in the EU and Japan; never for the app's own UI. See
  Platforms in [README.md](README.md).
- Replacing the system WebView in third-party plugins we don't own.
