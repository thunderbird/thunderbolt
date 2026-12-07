# Spike: embedding Gecko in Thunderbolt on macOS

**Question.** Can Thunderbolt's macOS app host Gecko in its own process, drawing a web page into a
native view inside the Tauri window, while keeping Firefox's process isolation (Fission) and
content sandbox?

**Why.** The in-app browser ([docs/features/webview.md](../../docs/features/webview.md)) is a Tauri
child webview (WKWebView) positioned over the content-view panel by
[`use-sidebar-webview.ts`](../../src/content-view/use-sidebar-webview.ts). We want Firefox's tab
security for that surface instead of hardening WKWebView ourselves. Android has GeckoView; desktop
has no supported embedding API.

This is a spike: the goal is an answer and a working proof, not mergeable code.

## What current Gecko already gives us

Findings from the Firefox source (`mozilla-firefox/firefox` at 164.0a1):

- **There is a GeckoView for iOS in tree.** `mobile/ios/` (app target), `widget/uikit/` (widget
  backend), `toolkit/xre/IOSBootstrap.mm` (entry points) and a Swift API in
  `mobile/ios/GeckoTestBrowser/GeckoView/` (`GeckoRuntime`, `GeckoSession`, `GeckoView`, delegates).
  iOS has the same constraint as us — the host app owns the UI run loop — so it is the closest
  existing model.
- **The GeckoView JS layer is platform-neutral.** `mobile/shared/modules/geckoview/*.sys.mjs`
  (navigation, progress, content, permissions, session store, content blocking, …) and
  `mobile/shared/chrome/geckoview/geckoview.xhtml` are shared by Android and iOS. The native side
  talks to it through `nsIGeckoViewView` / `nsIGeckoViewEventDispatcher`
  (`widget/nsIGeckoViewBridge.idl`), the same message names on both platforms
  (`GeckoView:LoadUri`, `GeckoView:GoBack`, …).
- **The iOS native glue is small.** `widget/uikit` is ~4k lines in total; the GeckoView-specific
  part — `EventDispatcher.mm` (~590), `GeckoViewOpenWindow` + `IOSView` in `nsWindow.mm`, and
  `IOSBootstrap.mm` — is roughly 1k. `GeckoViewOpenWindow` opens
  `chrome://geckoview/content/geckoview.xhtml` through the window watcher with the view as the
  argument, and returns the native view.
- **Gecko already shares the main run loop on macOS.** `widget/cocoa/nsAppShell.mm` processes Gecko
  events from a `CFRunLoopSource` on the main run loop; `nsAppShell::Run` just calls `[NSApp run]`.
  Whoever spins `NSApp` services Gecko. The comments still note that Camino (a Gecko embedder) ran
  `[NSApp run]` itself instead of `nsAppShell::Run`.
- **macOS UI must stay on the main thread**, so on macOS Gecko's main thread *is* the app's main
  thread (as on iOS). "Gecko on its own thread", as on Android, is not the macOS design.
- The old embedding entry point `XRE_InitEmbedding2` is gone; iOS boots through `XRE_main` via
  `MainProcessInit`, before `UIApplicationMain`.

## Approach

Port iOS GeckoView's native glue from UIKit to AppKit, reuse the shared GeckoView JS unchanged, and
let the host's `[NSApp run]` drive Gecko.

```
Thunderbolt.app (one process)
├── main thread: NSApp run loop — Tauri (tao) and Gecko's CFRunLoopSource
│     ├── Tauri window + WKWebView (Thunderbolt UI)
│     └── Gecko parent process: geckoview.xhtml per session, ChildView (NSView) in the panel
└── child processes, launched by Gecko: content (per site, sandboxed), GPU, RDD, socket, utility
```

## Stages

| # | Goal | Done when |
|---|---|---|
| 0 | Toolchain | `./mach bootstrap` + stock `browser` build runs on this Mac |
| 1 | macOS GeckoView target | New app target building `mobile/shared` GeckoView for macOS with `widget/cocoa`; AppKit `EventDispatcher` + `GeckoViewOpenWindow` returning an `NSView`; a bootstrap entry point |
| 2 | Minimal AppKit host | Small host app embeds the Gecko `NSView` in its own `NSWindow`, loads an https page, back/forward work |
| 3 | Security check | Content runs in sandboxed per-site processes (Fission on), verified, not assumed |
| 4 | Tauri host | Minimal Tauri app hosts the view; `NSApplication` subclass / delegate conflicts resolved |
| 5 | Write-up | Answer the question; list what a production version needs |

## Known risks

- **One `NSApplication` subclass per process.** Gecko uses `GeckoNSApplication` (overrides
  `sendEvent:` etc.); tao registers its own. Whichever calls `sharedApplication` first wins.
- **App delegate and main menu.** Gecko's `MacApplicationDelegate` and `res/MainMenu` nib vs tao's.
- **Startup order.** iOS starts Gecko before `UIApplicationMain`; Tauri wants to own `main` and run
  the loop itself. Likely needs a hook so `nsAppShell::Run` hands off to the host loop.
- **Child process launch and sandbox** assume Firefox's bundle layout (`plugin-container.app`,
  `omni.ja`, entitlements).
- **Window ownership.** The window watcher creates a top-level `nsCocoaWindow`; we need its
  `ChildView` hosted in our view. Spike may reparent; production wants a native-parent widget mode.

## Layout

- Gecko patches: branch `thunderbolt/gecko-embed-macos` in a local `mozilla-firefox/firefox`
  checkout (`~/Websites/firefox`), exported to `patches/` here as they stabilise.
- Host apps: `host-appkit/` (stage 2), `host-tauri/` (stage 4).

## Security findings so far

Things a desktop embedder silently loses unless it restates them, because they live in Firefox's
frontend or are keyed on "is a mobile build" rather than in Gecko core:

- **Content sandbox level.** macOS level 3 and `security.sandbox.content.mac.disconnect-windowserver`
  are set in `browser/app/profile/firefox.js`. iOS GeckoView uses level 1. `mobile/macos/app/mobile.js`
  restates the desktop values.
- **Bundled Remote Settings dumps.** `services/settings/dumps/*/moz.build` skips the blocklist and
  `security-state` (revocation / intermediate CA) dumps for every `mobile/*` app, relying on a
  runtime fetch. A production desktop target should bundle them.
- Fission (`fission.autostart`) defaults to true for all apps, so per-site processes are on.

## Gecko changes (branch `thunderbolt/gecko-embed-macos`)

| Change | Why |
|---|---|
| `mobile/macos/` app target (`moz.configure`, `confvars.sh`, `app/mobile.js`, installer) | Builds the shared GeckoView runtime for macOS; sets `MOZ_GECKOVIEW_MACOS` |
| `widget/moz.build` | Build `nsIGeckoViewBridge.idl` / `EventDispatcherBase` for `MOZ_GECKOVIEW_MACOS` too |
| `widget/cocoa/moz.build`, `components.conf` | Compile iOS's `EventDispatcher.mm` / `IOSBridge.mm` unchanged; register `Services.geckoviewBridge`; let GeckoView own the file and colour pickers |
| `widget/cocoa/GeckoViewMac.mm`, `GeckoViewMacBootstrap.h` | `GeckoViewMacMain` entry point and AppKit `GeckoViewOpenWindow` returning the session's `ChildView` |
| `widget/uikit/GeckoViewSwiftSupport.h` | `GeckoViewNativeView` = `NSView` on macOS, `UIView` on iOS |
| `widget/cocoa/nsAppShell.mm` | Run the embedder's loop in place of `[NSApp run]`; keep Gecko alive with no windows (`InitGeckoViewEmbedder`) |
| `toolkit/library/libxul.symbols` | Export `GeckoViewMacMain` and `GeckoViewOpenWindow` |
| `widget/cocoa/nsMenuBarX.mm` | Guard an unconditional include of `browser/`'s `nsIShellService.h` |
| `dom/push`, `toolkit/components/{passwordmgr,prompts}` `components.conf` | "Is GeckoView" was spelled `toolkit in (android, uikit)`; also exclude `MOZ_GECKOVIEW_MACOS` |
| `services/settings/dumps/gen_last_modified.py` | Know where `mobile/macos` keeps its dumps |

History uses Places for now; `MOZ_GECKOVIEW_HISTORY` (embedder-owned history) needs a per-window
`EventDispatcher` on the cocoa widget first.

## Results

### Stage 2: a host-owned window renders Gecko

`host-appkit/` boots Gecko in its own process (`GeckoViewMacMain`), opens a session
(`GeckoViewOpenWindow`), moves the session's `ChildView` into an `NSWindow` it created, and drives it
over the GeckoView event bus: `LoadUri` / `SetActive` in; `LocationChange`, `PageTitleChanged`,
`ProgressChanged`, `SecurityChanged`, `PageStart/Stop` out. `https://example.com` renders and the
host's status line and title follow navigation.

```
cd host-appkit && OBJDIR=~/Websites/firefox/obj-gv-macos ./build.sh && OBJDIR=... ./run.sh
```

What it took, beyond the stage 1 Gecko changes:

- **An app bundle.** Gecko derives its runtime dir as `<executable>/../Resources`; `build.sh` lays
  out `GeckoViewHost.app` like Firefox's (binaries in `MacOS/`, GRE in `Resources/`, symlinked to
  `dist/bin`). `NSPrincipalClass` must be `GeckoNSApplication`.
- **Exported entry points.** libxul exports only what `toolkit/library/libxul.symbols` lists.
- **`-silent`.** Otherwise toolkit's `DefaultCLH` opens `toolkit.defaultChromeURI`
  (geckoview.xhtml) as a startup window with no `nsIGeckoViewView`.
- **Session activation.** Embedder messages queue until the session's geckoview.xhtml fires
  `chrome-document-loaded`; `GeckoViewMac.mm` keeps a session registry and activates on it (iOS does
  this in `nsAppShell::Observe`). Activating on the window's initial `about:blank` drops the messages.
- **Explicit nulls** for nullable session settings (`sessionContextId` etc.); GeckoView checks
  `!== null`.
- **Dev builds** need `MozillaDeveloperRepoPath` / `MozillaDeveloperObjPath` in `Info.plist` so the
  content sandbox can read the symlinked runtime.
- **Sizing (spike hack).** The widget still takes its size from Gecko's own off-screen `NSWindow`, so
  the host resizes that window with its container. A real embedding mode should take the size, and
  visibility and focus, from the host view.

### Stage 3: Fission and the sandbox are real

Checked on the running host, not inferred from prefs. `tools/sandbox-check.c` asks the kernel
(`sandbox_check`) about each process; `MOZ_LOG=ProcessIsolation:4` shows Gecko's isolation decisions.

A top-level `data:` page with `https://example.org` and `https://example.com` iframes:

| Process | Remote type | Sandboxed | Read `~`, `~/Documents`, `/etc/hosts` | Network out |
|---|---|---|---|---|
| tab | `web` (top `data:` page) | yes | denied | denied |
| tab | `webIsolated=https://example.org` | yes | denied | denied |
| tab | `webIsolated=https://example.com` | yes | denied | denied |
| gpu, rdd | – | yes | denied | denied |
| host (Gecko parent) | – | no | allowed | allowed |

The parent being unsandboxed matches Firefox: it is the trusted process, and in Thunderbolt it would
be Thunderbolt itself.

### Stage 4: a Tauri app hosts Gecko in-process

`host-tauri/` is a Tauri 2.12 app (same `tauri` version as `src-tauri/`). Its left half is Tauri's
own WKWebView, standing in for Thunderbolt's chat. Its right half is a Gecko session, a native
`NSView` kept over a DOM slot with `ResizeObserver` → `set_browser_frame`, the way Thunderbolt's
in-app browser positions its child webview today. `https://example.com` renders. The lock and URL
in the panel come from Gecko's `SecurityChanged` / `LocationChange`, emitted as Tauri events.

```
GECKO_OBJDIR=~/Websites/firefox/obj-gv-macos host-tauri/build.sh
"$GECKO_OBJDIR/dist/GeckoTauriHost.app/Contents/MacOS/gecko-tauri-host"
```

The sandbox check gave the same result as stage 3: the GPU process, the example.com content
process and the spare content process are all sandboxed, with reads of `~`, `~/Documents` and
`/etc/hosts` denied and network-outbound denied. The parent (Tauri plus Gecko) is not sandboxed.

How the two event loops share the process:

- **Gecko boots first** and owns `main`: `gv_main` → `GeckoViewMacMain` → `XRE_main`. So `NSApp` is
  `GeckoNSApplication`, and tao's `sharedApplication` adopts it instead of creating `TaoApp`. Tao
  does install its own app delegate, replacing `MacApplicationDelegate`.
- **`nsAppShell::Run` hands off.** Where Gecko would call `[NSApp run]`, it calls the embedder's loop
  (`run_tauri`), and Tauri's `run` spins `[NSApp run]` itself. Gecko's work arrives through the
  `CFRunLoopSource` it already adds to the main run loop, so it is serviced either way.
- **Gecko must not quit when it has no windows.** With `-silent` there is no window at startup, so
  `nsAppStartup::Run` skipped the loop and shut down. `GeckoViewMac.mm` now enters the "last
  window closing survival area" at `profile-after-change`, as iOS does. The embedder owns the app's
  lifetime.
- **Replay `applicationDidFinishLaunching:`.** Gecko's startup has already finished launching
  `NSApp`, so tao's `[NSApp run]` never delivers it to tao's delegate, and tao waits for it before
  sending `Init`. With no `Init`, Tauri never creates windows. The glue re-sends it once the loop
  spins. A production embedding would want a hook in tao, or tao told it is starting
  mid-life.

Not checked yet: keyboard focus moving between the WKWebView and Gecko, Gecko's main menu vs
Tauri's, quitting through Tauri (Cmd-Q) running Gecko's shutdown, and the gap under the panel
(the same sizing hack as stage 2).

## Log

- 2026-12-04: research above. Stage 0 done: stock Firefox 164 builds in 23 min on an M5 Pro and
  renders a page. Stage 1 `mobile/macos` target compiles; working through packaging steps.
- 2026-12-07: stage 1 builds. Stage 2 renders a page in a host-owned window. Stage 3 verified
  per-site processes and kernel sandboxing. Stage 4: Gecko renders inside a Tauri window, in
  process, with the sandbox intact. Next: stage 5, the write-up.
