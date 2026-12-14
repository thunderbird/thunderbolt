# Spike: Tauri 3 with Gecko as the runtime (macOS and Android)

Can Tauri render the whole app with Gecko, the main window included, instead of
WKWebView? This spike builds a Tauri 3 runtime whose webviews are GeckoView for
macOS sessions, and runs a tiny Tauri 3 app on it. This README covers macOS.
The runtime has an Android backend too, on GeckoView; see
[ANDROID.md](ANDROID.md) for the plan and [android/README.md](android/README.md)
for results.

It builds on the preview-pane spike (`spikes/gecko-embed-macos` on
`spike/gecko-embed-macos`, PR #1724). The glue in `runtime/glue` started as a
copy of that spike's `host-tauri/glue`, so Gecko runs in its own process and
draws into the window through a `CALayerHost`. This spike adds an **app mode**
to that glue, for showing the app itself rather than the web.

## Result

Every check the test app makes passes in Gecko. The app shows each result on
its page (`app/frontend/main.js`):

| Check | How it works | Result |
| --- | --- | --- |
| Load the frontend | `https://tauri.localhost/` served by Tauri's own asset handler | ✅ |
| Invoke round trip | Tauri's default IPC: `fetch` to `https://ipc.localhost/ping`, CORS preflight included | ✅ `pong: hello from Gecko` |
| Rust event reaching JS | `emit` → `WebviewDispatch::eval_script` → Gecko | ✅ `"hello from Rust"` |
| Large binary response | A command returns 6 MB of raw bytes (`ipc::Response`) | ✅ 6291456 bytes, intact |
| Large binary request | `invoke` with a 5 MB `Uint8Array` body | ✅ 5242880 bytes, intact |
| CSP | `tauri.conf.json` sets a CSP without `'unsafe-eval'` and with `img-src 'self'` | ✅ `eval` and an external image are blocked |
| Navigation handler | A plugin's `on_navigation` refuses `example.com` for `main` | ✅ The page stays put; the guard logs the refusal |
| App and web side by side | An incognito child webview shows example.org under the app | ✅ Two helpers run at once, one per mode |
| Crash recovery | Killing the web helper; `on_web_content_process_terminate` reloads | ✅ A new web helper starts; the app helper carries on |

The page also runs Tauri's nine initialization scripts (`__TAURI_INTERNALS__`,
`window.__TAURI__` and the rest) before its own scripts.

## How it works

```
gecko-hello (Tauri 3 app)
└─ tauri-runtime-gecko (runtime/)        Runtime, windows (tao), webviews
   └─ glue (runtime/glue, Objective-C)    host side: CALayerHost views, input, sockets
        │  one socketpair per helper
        ├─▶ gecko-helper --app <profile> <hosts>   the app's own pages
        └─▶ gecko-helper <profile name>            pages from the web (incognito webviews)
            └─ GeckoView + new modules in the Firefox fork
```

Tauri hands a runtime four things per webview: custom scheme handlers, an IPC
handler, initialization scripts and `eval_script`. Gecko had none of them.
They are added on the Firefox fork's `thunderbolt/tauri3-gecko-runtime`
branch (commits `04d9c023a1` and `6a912b801d`), mostly in JavaScript. The one C++ change fixes a GeckoView for macOS
bug: its event dispatcher dropped binary data on the way to JavaScript.

- **`GeckoViewEmbedderHosts.sys.mjs`** (runtime-wide, parent process) serves
  the app's hosts. The embedder registers them (`tauri.localhost`,
  `ipc.localhost`). A request to one is held in `http-on-modify-request` and
  sent to the session it belongs to. The runtime's answer becomes the response
  through `nsIHttpChannelInternal.setResponseOverride`, the mechanism behind
  WebDriver BiDi's `network.provideResponse`. Every http(s) channel lives in
  the parent, so content processes need nothing. Bodies travel as bytes
  (`Uint8Array` ↔ `NSData` ↔ a pointer and length to Rust).
- The same observer asks the session about every **top-level http(s) load**,
  redirects included, before it connects (`GeckoView:Embedder:CheckNavigation`).
  Android's GeckoView asks this from `DocumentLoadListener`, but only Android
  builds compile that code; GeckoView for macOS only asked about new windows.
  The runtime passes the question to Tauri's `navigation_handler`, in both
  helpers. Like WebView2, it covers top-level loads only, not iframes.
- **`GeckoViewEmbedder.sys.mjs`** (per session) and its
  **`GeckoViewEmbedderChild/Parent`** actors handle the page side:
  - The initialization scripts run at `DOMDocElementInserted`, compiled with
    `ChromeUtils.compileScript` and run in the page's own world with
    `executeInGlobal`, as Firefox runs extensions' `world: "MAIN"` scripts.
    That way the page's CSP doesn't block them. `document.blockParsing` holds
    the parser until they're compiled.
  - `window.ipc.postMessage` is defined for app pages only, so Tauri's IPC
    fallback works too.
  - `eval` is the same compile-and-run, applied in order.
  - Only documents from the app's origins get any of this. The parent checks
    the origin again on every IPC message.

### Why `https://<scheme>.localhost` and not `tauri://localhost`

Gecko's storage layer (QuotaManager's `OriginParser`) accepts only a fixed
list of origin schemes. A `tauri://` origin would break IndexedDB and OPFS, and
PowerSync depends on both. Gecko also loads a custom scheme twice (once in the
parent to pick the process, then again in the content process), so every
process would need a handler.

An `https` origin avoids all of that: storage, secure-context APIs and CORS
work as for any site. Tauri 3 takes the URL template from the runtime
(`custom_scheme_url`), and Tauri already uses this form on Windows.

### Trusted and untrusted Gecko

Each mode is its own helper process:

- **App helper:** the app's own pages. It has a persistent profile
  (`~/Library/Application Support/<identifier>/Gecko`), non-private sessions,
  the app's hosts and IPC.
- **Web helper:** pages from the web. It uses the preview spike's throwaway,
  private profile and gets no hosts, no IPC and no init scripts.

An **incognito** webview (`WebviewBuilder::incognito(true)`) opens in the web
helper; every other webview opens in the app helper. The host enforces the
split, so a web helper that asks for an app host or sends an IPC message is
treated as broken and stopped.

The helpers start, crash and restart independently: killing the web helper
leaves the app running, and reloading the web webview starts a new web helper.

The channel between host and helper still caps a message at 4 MB, which bounds
what the host parses from an untrusted helper at once. A larger body travels
ahead of its message in 1 MB parts, up to 256 MB (`gv_channel.h`).

### Gecko's own network traffic

Out of the box Gecko makes requests of its own: remote settings, captive-portal
and connectivity checks, a region lookup, Safe Browsing list updates,
media-plugin updates, telemetry. Neither helper wants them, and each is cut off
twice:

1. **Off at the source.** Before Gecko starts, each helper writes a `user.js`
   into its profile (`kUserPrefs` in `helper/gv_engine.m`). That file switches
   off everything above except remote settings. Safe Browsing is off: its
   lists come from Google, and this build has no key for them.
2. **Refused if anything still asks.** The `user.js` also sets
   `geckoview.embedder.refuseBackgroundRequests`. From startup on, the fork's
   `GeckoViewEmbedderHosts` then refuses every http(s) request with Gecko's
   system principal and no session, and logs it as `refused: a background
   request`. Three kinds pass:
   - OCSP requests;
   - the proxy auto-config file;
   - hosts listed in `geckoview.embedder.backgroundRequestHosts`.

   Requests a page makes carry the page's principal and are never refused here.
   That includes requests from its workers, such as PowerSync's SharedWorker.

**Certificate revocation is checked on the device.** Remote settings stays on
for its CRLite filters, which list every revoked certificate from CAs in
Mozilla's root store. OCSP fetching is off (`security.OCSP.enabled` 0), so no
CA learns which sites a helper opens. Servers can still staple OCSP responses.
Certificates from CAs outside Mozilla's root store, such as a company's
internal CA, get no revocation check, as in Firefox with OCSP off. The allowed
hosts are the three remote settings needs:
- its server, `firefox.settings.services.mozilla.com`;
- its attachment CDN, which serves the filters,
  `firefox-settings-attachments.cdn.mozilla.net`;
- the CDN of the certificate chains that sign its data,
  `content-signature-2.cdn.mozilla.net`.

Mozilla sees anonymous downloads of the same filters every Firefox fetches. A
relay on Thunderbolt's backend could hide even the IP address.

A fresh profile polls remote settings about 30 s after start and downloads the
full filter (about 7 MB) plus the daily deltas. After that it polls every 6
hours. Apart from that polling, a session of the Thunderbolt app logs no
background requests. With the connectivity checks turned back on, step 2
refuses them. Before the signing-chain CDN was allowed, step 2 refused it too.

## Layout

| Path | What |
| --- | --- |
| `runtime/` | `tauri-runtime-gecko`. It implements `Runtime`, `RuntimeHandle`, `WindowDispatch`, `WebviewDispatch` and `WindowBuilder` over tao. |
| `runtime/src/engine.rs` | The boundary to Gecko: a `Session` per webview, plus callbacks for host requests, IPC and page events. |
| `runtime/glue/` | The C API over GeckoView (`geckoview_glue.h`): `gv_init`/`gv_open` for the web helper, `gv_init_app`/`gv_open_app` for the app helper. Also the channel (`gv_channel.*`), the accessibility bridge's declarations, and the helper process (`helper/`). |
| `app/` | `gecko-hello`, the Tauri 3 test app (`Builder::default().runtime(Gecko::default())`). |
| `tools/` | `make-bundle.sh` and `build-helper.sh`, from the preview spike. |

## Build and run

You need a GeckoView for macOS build of the Firefox fork's
`thunderbolt/tauri3-gecko-runtime` branch. The commands below use the release
objdir that the preview spike set up:

```sh
# In the Firefox checkout
MOZCONFIG=<mozconfig-gv-macos-release> ./mach build

# Here
cargo build
tools/make-bundle.sh <firefox>/obj-gv-macos-release target/debug/gecko-hello \
  app/Info.plist target/GeckoHello.app
```

Start `target/GeckoHello.app` like any app.

Thunderbolt itself runs on the runtime too. On this branch `src-tauri` is on
the Tauri 3 alpha, and its `gecko` feature selects the runtime. Build the
frontend first (`VITE_BROWSER_ENGINE=gecko bun run build`, which writes `dist/`; the
flag turns on the preview pane's browser). Then, from `src-tauri/`:

```sh
TAURI_CONFIG='{"identifier":"net.thunderbird.thunderbolt.gecko"}' \
  cargo build --features gecko,custom-protocol
../spikes/tauri3-gecko-runtime/tools/make-bundle.sh <firefox>/obj-gv-macos-release \
  target/debug/thunderbolt ../spikes/tauri3-gecko-runtime/thunderbolt/Info.plist \
  target/ThunderboltGecko.app
```

`custom-protocol` serves the built frontend from `http://tauri.localhost`
instead of the dev server. The identifier keeps its data apart from an
installed Thunderbolt.

The dev bundle links `dist/bin` and the fork's JavaScript is symlinked into
it, so a JS change only needs a restart. But both profiles keep Gecko's startup
cache, so first delete the `startupCache` folder in each of them, or the old
module keeps running:
- the app profile, in `~/Library/Application Support/<identifier>/Gecko`;
- the web profile, `$TMPDIR/<identifier>-web`.

## Findings and gaps

- **Accessibility is bridged but not verified.** A `CALayerHost` only shows
  pixels, so on its own the window's accessibility tree has no page content.
  The glue now bridges it the way WebKit does for its web process:
  - The helper makes a token for Gecko's view with AppKit's private
    `NSAccessibilityRemoteUIElement`.
  - The host lists that element as the child of the session's view.
  - The first time an assistive app reads the view, the host tells that helper,
    which forces Gecko's accessibility on for that run. Gecko otherwise waits
    for a signal that only reaches the host's NSApp.

  It builds and runs, but it hasn't been checked with VoiceOver or an
  accessibility inspector. The machine it was built on was locked, and the
  shell had no accessibility permission. Until it is checked, treat
  accessibility as the main risk. One known gap: the helper's elements still
  report the helper's own window as their parent, not the host's view.
- **Startup:** about 1.5 s from runtime start to page shown, with the startup
  cache cleared (release Gecko, debug Rust); not yet compared with WKWebView.
  Before first paint the window is empty.
- **Size: Gecko adds about 260 MiB to the app, or 95 MiB zipped.** Measured
  on the `SIGN=production` bundle from `make-bundle.sh` (Apple Silicon only),
  counting everything except Thunderbolt's own binary:

  | Gecko payload | Size |
  | --- | --- |
  | As built | 321 MiB |
  | Stripped (`strip -S -x`) | 258 MiB, of which XUL is 172 MiB |
  | Zip-compressed (`ditto -c -k`, roughly what a DMG or updater archive costs) | 95 MiB |
  | xz -9 | 62 MiB |

  That matches the first spike's 276 MiB stripped, and is in line with the
  ~170 MB that the GeckoView Android template (see Prior art) adds to an arm64
  APK. A universal (Intel and Apple Silicon) build roughly doubles it.
  `libonnxruntime` and `libmozinference` (14 MiB together) serve Firefox's
  local ML features, which Thunderbolt doesn't use, and could be left out of
  the build.
- **Tauri 2 would do as well.** `tauri::Builder::<R>` already takes a custom
  runtime: `tauri-runtime-servo` and `tauri-runtime-verso` run on stock Tauri
  2. Tauri 3 mainly makes the choice first-class
  (`Builder::default().runtime(...)` over a type-erased `DynRuntime`). Thunderbolt
  could take a Gecko runtime without moving to an alpha.
- **Wired since the first prototype:**
  - Tauri's `navigation_handler`, in both helpers.
  - `on_web_content_process_terminate`, on a content-process crash or a helper
    crash.
  - `can_go_back` and `can_go_forward`, from Gecko's history events.
- **Still stubbed in the runtime:**
  - `permission_request_handler`: Gecko's camera, microphone and location
    requests show the glue's own native prompts (from the preview spike), not
    Tauri's handler.
  - Cookies, zoom, print, devtools, `eval_script_with_callback` and
    `reparent`.
  - The window progress bar (`set_progress_bar`).
- **The preview pane's browser** (tabs, back, forward, reload, stop, address
  bar, load progress, the lock icon and load-error notices) is the first
  spike's frontend, behind the same `VITE_BROWSER_ENGINE=gecko` flag. Its
  webviews are built in `src-tauri/src/preview.rs` rather than from JS, so
  they can take Tauri's per-webview hooks: page loads, titles and new-tab
  requests (`new_window_handler`, answered with `Deny` while the frontend
  opens a tab) come through those on any runtime. The rest has no Tauri
  event or call, so the runtime adds two Gecko-only pieces:
  `tauri_runtime_gecko::on_page_status` reports in-page location changes,
  history, progress, security and load errors, and the platform webview from
  `with_webview` has `stop()`. Every tab is a private web page under the
  navigation guard, so the first spike's opener session isn't needed. The
  native view hides while a dialog covers it.
- **Window decorations:** title bar style, hidden title, traffic-light position,
  shadow and background color are applied as `tauri-runtime-wry` applies them.
  `data-tauri-drag-region` drags the window from the press the Gecko view
  received.
- **Vibrancy and theme match `main`.** In the app helper, the pref
  `geckoview.embedder.transparent` marks the content `<browser>` transparent
  (`geckoview.js`), so Gecko composites the page with alpha, and the helper's
  carrier window is clear. The `.mac-vibrancy` sidebar then shows the window's
  HudWindow (dark) or Sheet (light) material, as it does over WKWebView. The
  web helper stays opaque, since sites expect a white canvas. The host sends
  its effective appearance (Aqua or DarkAqua) to the helper on open and on
  every change, and the helper sets `NSApp.appearance`, so Gecko's
  `prefers-color-scheme` and native controls follow `setTheme()`.
- **App icon:** the bundle's `Info.plist` names `icon.icns`, a link to
  `src-tauri/icons/icon.icns`, and `make-bundle.sh` copies it into
  `Resources`.
- **Bodies are whole, not streamed.** Gecko's response override takes the body
  as one string, so a response is buffered on both sides. That's fine for
  assets; server-sent events or long downloads through an app host would need
  a streaming channel.
- **Initialization scripts bypass the page's CSP** on purpose, as WKWebView's
  user scripts do. The CSP itself holds for the page (see Result).

### What Thunderbolt's desktop shell would need

These are the engine-specific pieces in `src-tauri/`:

| Piece | On Gecko |
| --- | --- |
| `navigation_guard.rs` | Works through the navigation handler. Gecko asks about top-level loads only, as WebView2 does, so `main`'s https mini-app frames no longer need letting through. The `with_webview` part is WebKitGTK (Linux) only. |
| `webview_recovery.rs` | Works: `on_web_content_process_terminate` now fires. |
| `webview_permissions.rs` | Needs `permission_request_handler` wired (see above). |
| Browser panel (the preview pane) | Incognito child webviews in the web helper, built by `preview.rs` (see Findings). |
| `engine_support.rs` | Moot: the app ships its own Gecko, so Thunderbolt owns the engine's security updates instead of macOS. |
| `tauri-plugin-passkey` | Unaffected: it calls `ASAuthorizationController` natively and never touches the webview. |
| `lib.rs` `with_webview` | iOS only (WKWebView transparency); unaffected on macOS. |
| `frame_origin_acl.rs` | Android only. |

`with_webview` here only hands over the label. Nothing on macOS needs more
today.
- **Platforms:**
  - macOS and Android. The Android backend shares `engine.rs` and drives
    GeckoView over JNI; see [android/README.md](android/README.md).
  - Linux and Windows would need GeckoView-style embedding there (Gecko has no
    supported embedding API on either).
  - iOS can't render the app with Gecko. Apple allows other engines only
    in the EU and Japan, either in a dedicated browser app or for "in-app
    browsing", which Apple defines as web content and not "content embedded
    within or only obtainable via the app" (see
    [Alternative engines in the EU](https://developer.apple.com/support/alternative-browser-engines),
    [in Japan](https://developer.apple.com/support/alternative-browser-engines-jp/)).
    At most the preview pane could qualify, in a separate EU-only or
    Japan-only build, and Japan limits the embedded entitlement to engine
    stewards. No Gecko for iOS has shipped: in November 2026 Mozilla called
    the terms unworkable. Thunderbolt on iOS stays on WKWebView, which Tauri
    keeps doing with Wry.

## Alternative: a Gecko-owned app

This spike keeps Tauri in charge and embeds Gecko as its webview. The other
way round is to make Gecko the host, as
[Positron](https://github.com/mozilla/positron) did for Electron's API and
as Thunderbird is built today. A sketch, not tested:

- **Process:** Thunderbolt is a Gecko application, built like Thunderbird's
  `comm-central` or launched as an app directory by a Gecko runtime (qbrt's
  approach; whether Firefox's `--app` still works is unchecked). No Tauri,
  tao or macOS helper process.
- **Window:** a minimal privileged chrome window holding one remote
  `<browser>` with the React app, which stays in a sandboxed content process.
  Unlike Positron and Electron, app code never runs privileged.
- **Origin:** a custom protocol handler serves the app at a fixed origin, so
  IndexedDB and OPFS persist. A built-in WebExtension is a possible shortcut
  (stable origin, CSP, messaging); OPFS on extension origins is unchecked.
- **IPC:** a JSWindowActor pair, registered only for the app's browser. The
  child exposes `invoke()` to the page; the parent dispatches to the backend.
- **Backend:** `src-tauri`'s Rust as XPCOM components built into Gecko, or
  rewritten as privileged JavaScript modules.
- **Untrusted pages:** the preview pane is another remote `<browser>` in a
  private context with no actors registered.

What it gains:

- **Accessibility works as in Firefox**, since Gecko owns the window. The
  `CALayerHost` bridge, this spike's main risk, goes away.
- **Windows and Linux,** where Firefox's widget layer already runs. This
  spike can't reach them: GeckoView-style embedding exists only on Android
  and, through the first spike's port, macOS.
- **What this spike stubs or replaces:** devtools (the Browser Toolbox),
  print, zoom, cookies, permission prompts, platform passkeys through Gecko's
  WebAuthn, and Mozilla's updater.
- **One process model,** Gecko's own, with no host and helper to keep in sync.

What it costs:

- **Tauri's ecosystem.** Every plugin (deep-link, store, http, updater,
  haptics, passkey) and command needs a Gecko equivalent or a port.
- **A deeper fork.** A Gecko application build, the full mozilla-central
  toolchain, and internal surfaces (XUL in particular) that Mozilla keeps
  removing, instead of a small patch set on GeckoView. That burden ended
  Positron and qbrt once nobody owned them.
- **Nothing on Android or iOS.** On Android GeckoView is the only supported
  embedding (Firefox for Android uses it too), so a Gecko-owned Android app
  is close to this spike's: a Java activity hosting GeckoView sessions. iOS
  is ruled out either way (see Platforms above), and a Gecko-only design has
  no iOS story at all, where this one falls back to Wry.
- **Size** stays about the same; libxul is the bulk either way.

A middle ground: Gecko-owned on desktop, GeckoView on Android, and the
backend shared as a Rust library behind two thin IPC layers.

## Prior art

Tauri's maintainers have long said Firefox isn't an option because no
Firefox-based webview library exists
([tauri-apps/tauri#4219](https://github.com/tauri-apps/tauri/discussions/4219),
[#8524](https://github.com/tauri-apps/tauri/discussions/8524)). Tauri 3 makes
the runtime pluggable ([Implementing a runtime](https://v3.tauri.app/develop/webview-runtime/#implementing-a-runtime)),
which is the opening this spike uses. Other attempts, and where this spike
differs:

| Project | What it does | Where this spike goes further |
| --- | --- | --- |
| [shittim-plana/tauri-geckoview-template](https://github.com/shittim-plana/tauri-geckoview-template) (Android, GeckoView 128 ESR) | Keeps Tauri's Wry runtime and its system WebView, hidden, and lays a GeckoView over it. A WebExtension gives every page and frame `window.ipc.postMessage`, which reaches Rust through the hidden WebView's IPC. Assets come from a localhost server on a random port. | Replies and events: the template's go to the hidden system WebView, so `invoke` never resolves in Gecko; here Gecko is the runtime, so `invoke`, events and binary bodies round-trip. One engine, not two. IPC is offered only to the app's own hosts, not to every URL and frame. The app origin is fixed (`https://tauri.localhost`), so storage survives restarts, where a random port gives a new origin each launch. |
| [Sailfish OS gecko-embedlite](https://github.com/sailfishos/gecko-embedlite) (EmbedLite, on [sailfishos/gecko-dev](https://github.com/sailfishos/gecko-dev)) | A long-maintained Gecko embedding API for Qt on Linux phones. | Not used: it tracks old ESRs and targets Qt. This spike builds on GeckoView, which Mozilla ships and keeps current, through the GeckoView-for-macOS port of the first spike. |
| [mozilla/positron](https://github.com/mozilla/positron) (archived 2018) | An Electron-compatible app shell on a Gecko build: Electron's API on Gecko, so Electron apps could run on it. Discontinued in 2017 when Tofino, the browser it served, ended; its author judged Electron compatibility inessential and hard (a large, fast-moving API, Node, and a process model unlike Firefox's). | It copies Tauri's runtime interface, a small Rust trait set, rather than Electron's API, and needs no Node. Gecko is a component of a Rust host, not the host. App code stays unprivileged, behind Tauri's IPC, CSP and navigation guard. See "Alternative: a Gecko-owned app" for the Positron-like route. |
| [mozilla/qbrt](https://github.com/mozilla/qbrt) (archived) | Ran desktop apps on the Firefox runtime, like Electron. | qbrt was an app runtime, not a webview: no Rust host and no Tauri, and it is archived. |
| [gluon-framework/gluon](https://github.com/gluon-framework/gluon) | Drives the user's installed Firefox or Chromium from Node, as a browser window. | Gluon depends on whichever browser the user has and shares its profile and update cycle. This spike ships its own Gecko inside the app window, with Tauri's IPC, CSP and navigation guard. |

