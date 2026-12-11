# Spike: Tauri 3 with Gecko as the runtime (macOS)

Can Tauri render the whole app with Gecko, the main window included, instead of
WKWebView? This spike builds a Tauri 3 runtime whose webviews are GeckoView for
macOS sessions, and runs a tiny Tauri 3 app on it.

It builds on the preview-pane spike (`spikes/gecko-embed-macos` on
`spike/gecko-embed-macos`, PR #1724). The glue in `runtime/glue` started as a
copy of that spike's `host-tauri/glue`, so Gecko runs in its own process and
draws into the window through a `CALayerHost`. This spike adds an **app mode**
to that glue, for showing the app itself rather than the web.

## Result

All three milestones pass in Gecko:

| Milestone | How it works | Result |
| --- | --- | --- |
| Load the frontend | `https://tauri.localhost/` served by Tauri's own asset handler | ✅ |
| One invoke round trip | Tauri's default IPC: `fetch` to `https://ipc.localhost/ping`, CORS preflight included | ✅ `pong: hello from Gecko` |
| One Rust event reaching JS | `emit` → `WebviewDispatch::eval_script` → Gecko | ✅ `"hello from Rust"` |

The page also runs Tauri's nine initialization scripts (`__TAURI_INTERNALS__`,
`window.__TAURI__` and the rest) before its own scripts.

## How it works

```
gecko-hello (Tauri 3 app)
└─ tauri-runtime-gecko (runtime/)        Runtime, windows (tao), webviews
   └─ glue (runtime/glue, Objective-C)    host side: CALayerHost view, input, socket
        │  socketpair
        ▼
   gecko-helper --app <profile> <hosts>   Gecko's parent process (app mode)
   └─ GeckoView + three new modules in the Firefox fork
```

Tauri hands a runtime four things per webview: custom scheme handlers, an IPC
handler, initialization scripts and `eval_script`. Gecko had none of them.
They are added on the Firefox fork's `thunderbolt/tauri3-gecko-runtime`
branch (commit `04d9c023a1`), all in JavaScript (no C++ changes):

- **`GeckoViewEmbedderHosts.sys.mjs`** (runtime-wide, parent process) serves
  the app's hosts. The embedder registers them (`tauri.localhost`,
  `ipc.localhost`). A request to one is held in `http-on-modify-request` and
  sent to the session it belongs to. The runtime's answer becomes the response
  through `nsIHttpChannelInternal.setResponseOverride`, the mechanism behind
  WebDriver BiDi's `network.provideResponse`. Every http(s) channel lives in
  the parent, so content processes need nothing.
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

App mode is a separate Gecko instance with its own persistent profile
(`~/Library/Application Support/<identifier>/Gecko`) and non-private
sessions. It must never show the web, because its pages could reach the app's
hosts. Web pages stay in the preview spike's throwaway, private web-mode
helper. The glue is still single-instance: running both modes at once (app
plus preview) needs it to keep one helper per mode. That's the main refactor
before this can host Thunderbolt.

## Layout

| Path | What |
| --- | --- |
| `runtime/` | `tauri-runtime-gecko`. It implements `Runtime`, `RuntimeHandle`, `WindowDispatch`, `WebviewDispatch` and `WindowBuilder` over tao. |
| `runtime/src/engine.rs` | The boundary to Gecko: a `Session` per webview, plus callbacks for host requests, IPC and page events. |
| `runtime/glue/` | The C API over GeckoView (`geckoview_glue.h`; app mode is `gv_init_app` and the functions after it) and the helper process (`helper/`). |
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

The dev bundle links `dist/bin` and the fork's JavaScript is symlinked into
it, so a JS change only needs a restart. But the app-mode profile keeps Gecko's
startup cache, so delete the profile's `startupCache` folder first, or the old
module keeps running.

## Findings and gaps

- **Accessibility blocks shipping the main window this way.** The window's
  accessibility tree has no page content: a `CALayerHost` only shows pixels.
  It doesn't matter much for a preview pane, but VoiceOver couldn't use the
  app at all. Fixing it means bridging Gecko's accessibility tree across the
  process boundary (as WebKit and Chromium do for their out-of-process
  content), or running Gecko in the app's own process.
- **Startup:** about 1.5 s from runtime start to page shown, with the startup
  cache cleared (release Gecko, debug Rust); not yet compared with WKWebView.
  Before first paint the window is empty.
- **Tauri 2 would do as well.** `tauri::Builder::<R>` already takes a custom
  runtime: `tauri-runtime-servo` and `tauri-runtime-verso` run on stock Tauri
  2. Tauri 3 mainly makes the choice first-class
  (`Builder::default().runtime(...)` over a type-erased `DynRuntime`). Thunderbolt
  could take a Gecko runtime without moving to an alpha.
- **Stubbed in the runtime:**
  - Navigation policy: every navigation is allowed, and Tauri's
    `navigation_handler` isn't consulted yet. It needs a hook in Gecko's
    `OnLoadRequest`.
  - Cookies, zoom, print, devtools, `eval_script_with_callback` and
    `reparent`.
  - Several window decorations (traffic lights, title bar style, progress
    bar).
  - `can_go_back` and `can_go_forward` always return false.
- **Request and response bodies are base64 strings** that pass through a
  property list and the GeckoView dispatcher. That's fine for a small app;
  Thunderbolt's bundle and streaming responses would want a stream (or shared
  memory) instead.
- **CSP is untested.** Tauri's response headers, its CSP among them, reach
  Gecko with each asset, but the test app sets no CSP, so whether Gecko
  enforces it on a replaced response hasn't been checked. The initialization
  scripts bypass the page's CSP on purpose, as WKWebView's user scripts do.
- **Plugins that reach into WebKit** (`with_webview` users such as the passkey
  plugin) need Gecko equivalents. `with_webview` here only hands over the label.
- **Platforms:**
  - macOS only.
  - Linux and Windows would need GeckoView-style embedding there (Gecko has no
    supported embedding API on either).
  - Android would need a separate GeckoView (Java) runtime.
  - iOS can't use Gecko outside the EU's BrowserEngineKit rules, which only
    allow browser apps.
