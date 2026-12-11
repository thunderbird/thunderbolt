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
- Host app: `host-tauri/` (stage 4). The stage 2 AppKit host was removed once the Tauri host
  replaced it; it's in the history up to `d4ecbd503`.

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
- **Lockdown Mode.** On macOS it changes only WebKit: it turns off WebKit's JIT and parts of the web
  platform in every app, but not in other engines. Gecko's own check (`nsXPConnect.cpp`) was iOS-only,
  so the Gecko pane ignored it while Thunderbolt's WKWebViews followed it. The fork now follows it:
  with Lockdown Mode on, the parent turns off the JIT in content processes, plus WebAssembly, WebGL,
  WebRTC and downloadable fonts, and locks those prefs before any content process starts. Apple
  doesn't publish the full list of what it turns off in WebKit, so this list is a best guess.
- **OS exploit mitigations.** WebKit's web-page, network and GPU processes are `arm64e`, so they
  have pointer authentication. They also carry Apple's Enhanced Security entitlements
  (`com.apple.developer.hardened-process`, IPC containment, checked allocations, and memory tagging on
  M5 Macs). Gecko is built as plain `arm64` and uses none of them, and neither does Mozilla's Firefox
  (`mozglue/misc/StackWalk.cpp` says Gecko isn't built as `arm64e`). An `arm64e` Gecko needs
  pointer-authentication support in SpiderMonkey's ARM64 JIT, which has none, and a Rust toolchain
  that builds `std` for `arm64e-apple-darwin`, a target with no prebuilt standard library. That's a
  large effort, best taken up with Mozilla. Gecko already has stricter libc++ hardening
  (`EXTENSIVE`) than Enhanced Security's default, and initializes stack variables with a pattern.
- **Enhanced Security without `arm64e`.** Some Enhanced Security entitlements don't need `arm64e`,
  so we tried them on the helper and the content processes (ad hoc signed, dev bundle only):
  - With `platform-restrictions-string` "2" (dyld and Mach messaging checks), Gecko dies at startup.
    The kernel kills the helper with `EXC_GUARD` (`GUARD_TYPE_MACH_PORT`, `ILLEGAL_MOVE`) when
    `CrashReporter::OOPInit` sends the crash helper a port over Mach IPC
    (`crash_helper_common::platform::mach::mach_msg_send`). Gecko's other Mach IPC, such as IPC
    setup in `ipc/glue`, may break the same rule once the crash helper is fixed.
  - Without it, everything else runs: `hardened-process`, `enhanced-security-version-string` "2",
    `dyld-ro`, and `checked-allocations` in soft mode. The helper and every content process ran
    with them, pages loaded, and JavaScript speed didn't change. Browsing produced no
    memory-tagging reports, but that proves little: Gecko allocates through its own allocator
    (mozjemalloc), not the system one that `checked-allocations` tags, so memory tagging only
    covers Gecko's heap once mozjemalloc learns to tag.

## Gecko changes (branch `thunderbolt/gecko-embed-macos`)

| Change | Why |
|---|---|
| `mobile/macos/` app target (`moz.configure`, `confvars.sh`, `app/mobile.js`, installer) | Builds the shared GeckoView runtime for macOS; sets `MOZ_GECKOVIEW_MACOS`; restates the sandbox prefs; turns off fast shutdown so quitting returns to the host |
| `widget/moz.build` | Build `nsIGeckoViewBridge.idl` / `EventDispatcherBase` for `MOZ_GECKOVIEW_MACOS` too |
| `widget/cocoa/moz.build`, `components.conf` | Compile iOS's `EventDispatcher.mm` / `IOSBridge.mm` unchanged; register `Services.geckoviewBridge`; let GeckoView own the file and colour pickers |
| `widget/cocoa/GeckoViewMac.mm`, `GeckoViewMacBootstrap.h` | Entry points: `GeckoViewMacMain` (Gecko owns `main`), `GeckoViewMacStart` (start inside a running `NSApp`), `GeckoViewOpenWindow`, `GeckoViewMacEmbedView` / `GeckoViewMacSetViewFrame`, `GeckoViewMacRequestQuit` |
| `widget/cocoa/nsCocoaWindow.{h,mm}` | Host-view mode: `EmbedInHostView` / `SetEmbeddedViewFrame`; host window's occlusion, key state and frame; `ChildView` edit actions |
| `widget/EventMessageList.inc`, `MiscEvents.h`, `ContentCache.cpp`, `dom/events/EventStateManager.cpp` | `eContentCommandSelectAll` → `cmd_selectAll`, forwarded to remote content |
| `toolkit/xre/MacApplicationDelegate.mm`, `widget/cocoa/NativeMenuSupport.mm` | Leave a running host's app delegate and menu bar alone |
| `widget/uikit/GeckoViewSwiftSupport.h` | `GeckoViewNativeView` = `NSView` on macOS, `UIView` on iOS |
| `widget/cocoa/nsAppShell.mm` | Run the embedder's loop in place of `[NSApp run]`, or a nested loop when started late; keep Gecko alive with no windows (`InitGeckoViewEmbedder`); leave `terminate:` unswizzled so the host's delegate decides; skip the `MainMenu` nib in a running host |
| `toolkit/library/libxul.symbols` | Export the `GeckoViewMac*` entry points and `GeckoViewOpenWindow` |
| `widget/cocoa/nsMenuBarX.mm` | Guard an unconditional include of `browser/`'s `nsIShellService.h` |
| `dom/push`, `toolkit/components/{passwordmgr,prompts}` `components.conf` | "Is GeckoView" was spelled `toolkit in (android, uikit)`; also exclude `MOZ_GECKOVIEW_MACOS` |
| `services/settings/dumps/gen_last_modified.py` | Know where `mobile/macos` keeps its dumps |
| `js/xpconnect/src/nsXPConnect.cpp` | Follow macOS Lockdown Mode: no JIT in content processes, and no WebAssembly, WebGL, WebRTC or downloadable fonts |

History uses Places for now; `MOZ_GECKOVIEW_HISTORY` (embedder-owned history) needs a per-window
`EventDispatcher` on the cocoa widget first.

## Results

### Stage 2: a host-owned window renders Gecko

A standalone AppKit host (`host-appkit/`, since removed; see Layout) booted Gecko in its own
process (`GeckoViewMacMain`), opened a session (`GeckoViewOpenWindow`), moved the session's
`ChildView` into an `NSWindow` it created, and drove it over the GeckoView event bus: `LoadUri` /
`SetActive` in; `LocationChange`, `PageTitleChanged`, `ProgressChanged`, `SecurityChanged`,
`PageStart/Stop` out. `https://example.com` rendered and the host's status line and title followed
navigation.

What it took, beyond the stage 1 Gecko changes:

- **An app bundle.** Gecko derives its runtime dir as `<executable>/../Resources`; its `build.sh` laid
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

This records how the embedding first worked. "Gecko starts late, embedding as a Gecko API" below
replaces its boot order and the host-side workarounds.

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

#### Focus, menus, quitting and layout

Driven through the running app (Argent's macOS tools), with window-only captures to check pixels:

| Check | Result |
|---|---|
| Panel fills its DOM slot | Yes, measured to the pixel with a page bordered in red |
| Type in the WKWebView's URL field, Enter navigates Gecko | Yes |
| Click into a page `<input>`, type | Yes; focus ring and caret in Gecko, the URL field loses focus |
| Click back to the URL field | Yes; Gecko's input loses focus and keys go to WKWebView only |
| Panel keeps painting across focus changes | Yes |
| Cmd-Q and the app menu's Quit | Gecko quits, shuts down, every child exits, exit code 0 |
| Cmd-A / C / X / V inside Gecko | **No**: Tauri's Edit menu items are disabled while Gecko has focus, and the shortcuts don't reach content |
| Menu bar | Tauri's. Gecko's `res/MainMenu` nib adds a stray second "Quit" |

What made the first five work, all in `host-tauri/glue/geckoview_glue.m` unless noted:

- **Gecko's own window must never be key.** The session's off-screen `ToolbarWindow` had made
  itself key, so every keystroke went to an invisible window and typing in Tauri did nothing. The
  glue swaps it to a subclass that refuses key and main status.
- **Report the host window's focus to Gecko.** Gecko activates a ChildView (focus, caret, key
  events into content) when the view's window becomes key with the view as first responder, but it
  only watches its own windows. `GVFocusTracker` watches the Tauri window's key state and
  first responder (KVO) and calls the ChildView's `viewsWindowDidBecomeKey` /
  `viewsWindowDidResignKey`, the path Gecko keeps for Camino-style embedders.
- **Occlusion.** macOS reports the ordered-out window as occluded and Gecko pauses its compositor,
  so the panel went blank after the first interaction. The spike sets `MOZ_WINDOW_OCCLUSION=0`.
- **Geometry.** The DOM rect is in the WKWebView's coordinates, and Tauri's WKWebView runs under
  the title bar with the page inset by `safeAreaInsets.top` (32pt). Gecko's own window is also
  full-size-content, and Gecko leaves its title bar out of the page area, so the glue sizes that
  window by its `contentLayoutRect`. Getting either wrong left a 32pt band.
- **Quitting** (Gecko changes). Gecko swizzles `-[NSApplication terminate:]` to a no-op and relies on
  `MacApplicationDelegate.applicationShouldTerminate:` to start its quit, but tao has replaced that
  delegate, so Quit did nothing. Now:
  - With `MOZ_GECKOVIEW_MACOS`, Gecko leaves `terminate:` alone, as it already does for Cocoa
    embedders.
  - A new export, `GeckoViewMacRequestQuit`, does what Firefox's delegate does. The glue puts it in
    tao's delegate as `applicationShouldTerminate:`, and Tauri's `ExitRequested` maps to it too.
  - Tauri runs with `run_return`, not `run`. `run` calls `process::exit` when its loop ends, which
    would skip Gecko's XPCOM shutdown. With `run_return`, Gecko's quit stops `NSApp`, Tauri returns
    into `nsAppShell::Run`, and Gecko shuts down normally.

The edit commands are the clear remaining gap. Gecko's `ChildView` doesn't implement AppKit's
responder actions (`copy:`, `paste:`, `selectAll:`, `undo:`) or validate them. Firefox gets those
commands from its own XUL menu bar instead, so any host menu bar sees them as unavailable.

### Release build: size, startup and memory

A release Gecko (`mozconfig-gv-macos-release`: optimized, no debug checks, **no PGO or LTO**,
unlike official Firefox) against the same host built as today's Thunderbolt: the browser panel
as a Tauri child WKWebView (`ENGINE=webview`). Both are release builds of `host-tauri`,
measured on an M5 Pro with `tools/measure.py`.

```
GECKO_OBJDIR=~/Websites/firefox/obj-gv-macos-release PROFILE=release host-tauri/build.sh
ENGINE=webview PROFILE=release host-tauri/build.sh
tools/measure.py --label gecko   "$GECKO_OBJDIR/dist/GeckoTauriHost.app/Contents/MacOS/gecko-tauri-host"
tools/measure.py --label webview host-tauri/target/release/gecko-tauri-host
```

**Startup** to a small page served from 127.0.0.1, in ms after launch. These are medians of the
five launches that follow the first.

| Mark | WKWebView | Gecko |
|---|---|---|
| `main` | 15 | 43 |
| Gecko ready (`nsAppShell::Run` hands off) | – | 333 |
| Tauri ready (`setup`) | 219 | 420 |
| Browser panel opened | 314 | 502 |
| Page loaded | 397 | **579** (+182) |

- Gecko boots in about 290 ms, and it boots *before* Tauri makes its window, so the whole window
  appears about 200 ms later, not just the panel. Hiding that means starting Gecko only when the
  panel first opens, inside an already running `NSApp`. Gecko has a path for that (the Cocoa
  embedder case, `mRunningCocoaEmbedded`), but the spike doesn't use it yet.
- **First launch after installing or updating Gecko** spends another 1.3–2.5 s before `main`.
  macOS validates the new 250 MB XUL once. Re-signing only the host binary costs about 50 ms;
  re-signing XUL brings the 1.4 s back. A separately updated runtime pays this once per update.
  Whether notarization changes it isn't measured.

**Memory** is the sum of `footprint` over every process the app owns, about 10 s after load. It
counts both WKWebViews in the baseline, and the chat-side WKWebView in the Gecko build.

| Page | WKWebView | Gecko | Difference |
|---|---|---|---|
| Local probe page | 119 MiB | 276 MiB | +157 MiB |
| en.wikipedia.org/wiki/Firefox | 221 MiB | 603 MiB | +382 MiB |

On Wikipedia, per process:

| Process | WKWebView | Gecko |
|---|---|---|
| Web content | 125 MiB | 102 MiB |
| Media decoding (RDD) process | – | 16 MiB |
| GPU | 18 MiB | **308 MiB** |
| App process (Tauri, plus Gecko's parent in the Gecko build) | 42 MiB | 118 MiB |

- Gecko's content process is leaner than WebKit's on the same page.
- The cost is Gecko's GPU process and Gecko's parent-side engine in the app's process. The GPU
  process is covered in the next section.

#### Where the GPU process memory goes

Measured on the same Wikipedia page with throwaway scripts that set prefs through the profile's
`user.js`. Gecko copies `user.js` prefs into `prefs.js` at shutdown, so each run has to clear
them there too, or one experiment's pref leaks into every later run.

- **It is GPU driver memory, not heap.** `footprint` puts about 85% of it in the graphics
  categories: "owned physical footprint (unmapped) (graphics)", IOAccelerator and IOSurface. The
  ordinary heap is about 10 MiB.
- **Gecko's own reporters explain only about 70 MiB of it.** WebRender reports render targets,
  depth targets, its texture atlas and swap chains (`memory_info_dumper.watch_fifo.enabled`, then
  write `memory report` to `$TMPDIR/debug_info_trigger`). The rest is held by the driver and
  attributed to nothing in Gecko. Apple's OpenGL, which WebRender uses here, runs on Metal, so it
  is likely the driver's own copies and pools. Confirming that needs Instruments' Metal
  resource tracking.
- **It isn't stable.** Identical runs land at either about 148 or about 305 MiB, and waiting
  longer doesn't move it.
- **It isn't caused by the embedding.** Firefox 161 itself, on the same page with a throwaway
  profile, holds 413 MiB in its GPU process, three runs out of three.
- **Gecko won't give it back.** Minimizing memory (what Gecko does under memory pressure)
  changes nothing.
- **macOS's native compositor helps.** Turning it off (`gfx.webrender.compositor=false`) raises
  the GPU process to 325 MiB.
- **Software WebRender removes most of it.** With `gfx.webrender.software=true` the GPU process
  holds 77–80 MiB on Wikipedia, three runs out of three, and the whole Gecko side drops from
  400–530 to about 310 MiB.

What software rendering costs was measured by auto-scrolling a heavy local page for 10 s: 400
cards with gradients, rounded corners, shadows and text (`tools/scroll-test.py <label> <binary>
[pref=value ...]`). Medians of two runs:

| | WKWebView | Gecko, GPU | Gecko, software |
|---|---|---|---|
| Frame rate | 60 fps | 60 fps | 60 fps |
| 95th-percentile frame | 17 ms | 17.5–19.4 ms | 17.5 ms |
| CPU during scroll, all processes (100% = one core) | 8% | 21% | 22% |
| GPU process after scrolling | 25 MiB | 161 MiB | 104 MiB |

On an M5 Pro, software WebRender scrolls this page just as smoothly at the same CPU cost. It
also halves the memory gap to WKWebView. Firefox uses software WebRender only as a fallback, and
this one fast machine doesn't show what it costs elsewhere. Before choosing it as the default,
measure it on:
- the oldest supported Intel Mac and a base M1
- a 5K display and a full-screen window, where the pixel count is much higher
- video and WebGL

Separately, Gecko uses two to three times WKWebView's CPU while scrolling, whichever renderer
it uses.

**Size**, Apple Silicon only:

| | Size |
|---|---|
| `mach package` output, as built | 351 MiB |
| Stripped, test binaries removed (`http3server`, `zucchini-gtest`, `ZeroRttAcceptServer`) | **276 MiB** |
| Same, xz-compressed (rough download size) | 68 MiB |
| XUL stripped (Firefox 161's PGO/LTO arm64 XUL: 163 MiB) | 173 MiB |
| `omni.ja`, GeckoView's JS and resources (Firefox's toolkit one is 48 MiB, plus 54 MiB in `browser/`) | 51 MiB |

A universal build roughly doubles the binaries, so expect around 500 MiB, close to Firefox
161's 527 MiB. Obvious further trims are the ML runtime (`libonnxruntime`, 10 MiB) and a
duplicated crash reporter (7 MiB).

**Verdict.** Nothing here rules the approach out, but none of it is free:
- about 0.2 s more startup, before the window even shows (late start, in the next section, moves
  this to the panel only)
- 150–400 MiB more memory, mostly the GPU process
- about 280 MiB more disk on Apple Silicon (around 70 MiB to download), roughly double for a
  universal build

PGO and LTO should shrink the size and startup numbers somewhat. Software WebRender roughly
halves the memory gap, if it holds up on slower Macs.

### Gecko starts late, embedding as a Gecko API

The second pass turned stage 4's host-side workarounds into Gecko API. Tauri now starts normally
(`[NSApp run]`, `NSApp` is tao's `TaoApp`), and Gecko starts only when the browser panel first
opens.

**Starting Gecko inside a running app.** The glue `dlopen`s `XUL` (from the executable's
directory) and calls the new `GeckoViewMacStart(argc, argv, runtime, ready, context)`:

- It schedules `XRE_main` with `CFRunLoopPerformBlock` on the main run loop. Calling it inside
  tao's event handler would make tao queue every event Gecko's startup delivers, and
  `dispatch_async` on the main queue would block it for Gecko's whole lifetime.
- `NSApp` is already running when Gecko's app shell is created, so Gecko takes its existing Cocoa
  embedder path (`mRunningCocoaEmbedded`). Under `MOZ_GECKOVIEW_MACOS` it also skips its app
  delegate, the `MainMenu` nib and the fallback native menu bar, so the host keeps its delegate
  and menus. The stray Quit item is gone.
- `nsAppShell::Run` calls `ready` (the glue then opens the sessions queued meanwhile) and spins a
  nested `nextEventMatchingMask:` / `sendEvent:` loop until Gecko quits. Quitting stops `NSApp`;
  after `XRE_main` returns, Gecko posts a wake-up event so tao's `[NSApp run]` returns too.
- The app delegate keeps one hook: `applicationShouldTerminate:` calls `GeckoViewMacRequestQuit`
  and cancels, and Gecko ends the app when its shutdown is done. Tauri's `ExitRequested` does the
  same through `gv_quit_if_running`, which is a no-op if Gecko never started.
- Release Gecko defaults to `toolkit.shutdown.fastShutdownStage` 1, which exits the process at
  `profile-before-change` and so skips the host's own shutdown. `mobile/macos/app/mobile.js` sets
  it to 0: an embedded engine must hand control back to its host.

There is no `applicationDidFinishLaunching:` replay and no `run_return` any more.

**Embedding the view.** `GeckoViewMacEmbedView(window, parentView)` and
`GeckoViewMacSetViewFrame(window, rect)` replace the glue's five workarounds. Both sit on
`nsCocoaWindow`:

- The session's `ChildView` moves into the host view. Gecko's own window is ordered out and marked
  `embeddedInHost`, so it can never become key or main. `Show` and `IsVisible` now show or hide
  the view.
- The host window is registered with Gecko's per-window key-state tracking, the path kept for
  Camino-style embedders, so focus follows the host window. `ChildView`'s
  `becomeFirstResponder` / `resignFirstResponder` activate and deactivate it within that window.
- Occlusion is the host window's, so `MOZ_WINDOW_OCCLUSION=0` is gone, and the compositor pauses
  correctly when the Tauri window is hidden.
- Moving or resizing the host window or the view keeps Gecko's own window frame on the view's
  screen rect, which Gecko uses for popups and screen coordinates. That removes the title-bar
  arithmetic.

**Edit commands.** `ChildView` implements `cut:`, `copy:`, `paste:`, `delete:`, `selectAll:`,
`undo:` and `redo:` as content command events, so the host's Edit menu and its shortcuts reach
web content, including the out-of-process tab. A new `eContentCommandSelectAll` maps to
`cmd_selectAll`, forwarded to the remote browser like the others.

Driven through the running app with Argent, on a test page that logs its events:

| Check | Result |
|---|---|
| Window appears before Gecko starts; `NSApp` is `TaoApp` with tao's delegate | Yes |
| Panel paints with occlusion tracking on | Yes |
| App menu has only Tauri's items | Yes |
| URL field in the WKWebView, Enter navigates Gecko | Yes |
| Click a page `<input>`, type | Yes |
| Edit → Select All / Copy, then Paste into a `<textarea>` | Yes; the page saw `copy` and `paste` and the text arrived |
| Cmd-A, Cmd-Z in a page field | Yes |
| Click back to the WKWebView | Gecko's page gets `blur` |
| Resize the window | Panel follows its DOM slot |
| Quit menu and Cmd-Q (debug), Cmd-Q and the close button (release) | Full shutdown to `profile-before-change`, then the host's `RunEvent::Exit` |

**Startup**, release build, same method as above (medians of launches 2–6, ms after launch):

| Mark | WKWebView | Gecko, starting first | Gecko, late start |
|---|---|---|---|
| `main` | 28 | 43 | 16 |
| Tauri ready (`setup`) | 218 | 420 | 196 |
| Browser panel opened | 301 | 502 | 262 |
| Gecko ready | – | 333 | 438 |
| Page loaded | 382 | 579 | 628 |

The window is now as fast as the WKWebView baseline. Gecko's ~180 ms boot moves into the panel,
so the first page in it is about 250 ms behind WKWebView; the spike opens the panel at startup,
so in Thunderbolt, where it opens on demand, that cost lands on the first click. Memory is
unchanged (278 MiB on the probe page). On the first launch after a new XUL, the window shows at
440 ms and only the panel waits for the 2.5 s validation.

Still open:

- **`<select>`.** GeckoView hands the dropdown to the embedder as a `GeckoView:Prompt` (choice)
  message, and the glue has no prompt delegate, so the dropdown doesn't open. This is host work:
  the Swift API's `PromptDelegate`, drawn as an `NSMenu`.
- **Shortcut key events.** Cmd shortcuts the host menu handles reach the page as commands, not as
  `keydown`, unlike in Firefox. Pages that bind their own Cmd shortcuts won't see them.
- The sandbox check wasn't re-run after this change; the content processes still start with
  `-sbStartup` and sandbox level 3.

## Answer

**Yes.** Thunderbolt's macOS app can host Gecko in its own process. Gecko draws the in-app browser
into a native view inside the Tauri window, the per-site content processes are Fission-isolated,
and every child process is under the macOS content sandbox (level 3: no home-folder reads, no
direct network). All of that was verified on the running app, not inferred from prefs.

This isn't a new browser engine port. It's an embedding layer. Firefox's iOS GeckoView already
splits Gecko from its host UI, and its JS layer and native event bus work on macOS unchanged. The
Gecko patch set is about 1,050 lines across 30 files (`git diff` on the
`thunderbolt/gecko-embed-macos` branch), including the host-view mode and edit commands. The rest
is host glue: about 380 lines of Objective-C and 250 of Rust.

What the spike doesn't settle, and what decides whether to ship it, is the cost of owning a
Gecko build. The engine work is the easy part.

## What production needs

### In Gecko (upstreamable)

1. **A host-view widget mode for cocoa.** Done in the spike as `EmbedInHostView` (see "Gecko starts
   late"). It still reparents the `ChildView` out of a hidden `NSWindow` that Gecko keeps for
   popups and screen coordinates. Upstream, the widget would be created with an `NSView` parent
   from the start, and that window would go.
2. **AppKit edit actions on `ChildView`.** Done, mapped to content commands. Still missing: menu
   validation (`validateMenuItem:` against the command state, so Copy greys out with no
   selection) and `keydown` for shortcuts the host menu consumes.
3. **An embedder lifecycle.** Done: `GeckoViewMacStart` inside a running `NSApp`, no `MainMenu`
   nib, delegate or fallback menu bar, and a quit that returns to the host. What's left is
   documenting the contract and running Gecko's widget and shutdown tests against it.
4. **History and storage.** The spike uses Places for history (`MOZ_PLACES`). For a private
   in-app browser, `MOZ_GECKOVIEW_HISTORY` with no-op storage is the better fit, which needs a
   per-window `EventDispatcher` on cocoa first.
5. **Restated security defaults** (see "Security findings"): keep the desktop sandbox level in
   `mobile/macos/app/mobile.js`, and bundle the blocklist and `security-state` Remote Settings
   dumps, which every `mobile/*` app skips today.
6. **OS exploit mitigations.** Build Gecko as `arm64e`, with pointer authentication in
   SpiderMonkey's JIT, and adopt Enhanced Security, including memory tagging on M5 Macs, to match
   WebKit's processes (see "Security findings"). The entitlements that don't need `arm64e` can
   ship first. Mach platform restrictions need Gecko's Mach IPC fixed, starting with the crash
   helper, and memory tagging needs tagging in mozjemalloc.

### In the host

1. **A Tauri plugin**, `tauri-plugin-gecko`, owning `gv_*` and the session lifecycle. Port the
   iOS Swift API (`GeckoRuntime` / `GeckoSession` and their delegates) rather than the spike's
   hand-written dispatcher, for navigation, permissions, prompts (`<select>`, alerts, auth),
   downloads, find, popups, file and colour pickers, and crash recovery.
2. **Tao/Tauri changes.** With Gecko starting late, Tauri runs unmodified. The one hook left is
   `applicationShouldTerminate:` on tao's delegate, which the spike installs with
   `class_replaceMethod`; tao should offer it.
3. **Thunderbolt integration.** Replace the child WKWebView in `use-sidebar-webview.ts` with a
   Gecko session behind the same commands. Android already has GeckoView, so the same plugin API
   can sit over both.
4. **App identity and data.** Give Gecko Thunderbolt's vendor and app name. In the spike, the crash
   reporter client tried `~/Library/Application Support/Firefox` and was denied. Decide on crash
   reporting and turn telemetry (Glean) off or route it to Thunderbolt. Keep a profile per
   account, or a throwaway one per launch for private browsing.

### Packaging and release

1. **Bundle layout.** Thunderbolt.app carries XUL and the GRE in `Contents/Resources`, plus
   `plugin-container.app`, `gpu-helper.app` and `crashhelper` in `Contents/MacOS`, all signed and
   notarized. Children need Firefox's entitlements, for example JIT for content. Release-build
   size and startup time weren't measured. The spike's debug runtime is 467 MB unstripped, which
   says nothing about a release build.
2. **Security updates on Firefox's cadence.** This is the real cost. To keep Firefox's tab
   security, Thunderbolt has to ship each Gecko security release within days: a major release
   every 4 weeks, plus dot releases. That means rebasing the patch set, rebuilding (23 min on an
   M5 Pro for a full build), running Gecko's tests for the touched areas, and re-signing. A Gecko
   that lags behind is less safe than WKWebView, which macOS patches itself.
3. **Upstream or fork.** Carried locally, the patch set is a merge cost every 4 weeks. Proposed
   upstream as a supported `mobile/macos` GeckoView target (it reuses the iOS work almost as is),
   it would become Mozilla's to maintain. That needs the Mozilla involvement deliberately left out
   of this spike.
4. **Other desktops.** Windows and Linux need the same embedding layer on their widget backends
   (`widget/windows`, `widget/gtk`). The JS layer and the host API carry over; the native glue
   and the host-view widget mode don't.

### Getting Gecko updates without reshipping Thunderbolt

Recommendation: ship Gecko as a **separately updated runtime**, the way Edge's WebView2 Evergreen
runtime and Android System WebView work, and automate the pipeline that produces it.

- **Load Gecko at runtime.** Thunderbolt ships without Gecko and loads a versioned runtime from
  `~/Library/Application Support/Thunderbolt/GeckoRuntime/<version>/`, which has its own updater.
  The spike already `dlopen`s XUL at runtime, from next to the executable; pointing it at the
  runtime folder is a path change.
- **Keep a stable host contract.** The host only uses five C entry points (`GeckoViewMacStart`,
  `GeckoViewOpenWindow`, `GeckoViewMacEmbedView`, `GeckoViewMacSetViewFrame`,
  `GeckoViewMacRequestQuit`) and the GeckoView message protocol. Version
  both, so a new runtime keeps working with an installed Thunderbolt, as Android GeckoView does
  with its public API.
- **Sign under Thunderbolt's team.** The hardened runtime only loads code signed by the app's own
  team. Every runtime build, helper processes included, must be signed and notarized as
  Thunderbolt's. Never fall back to `disable-library-validation`: it lets other code into the
  process.
- **Treat the updater as security-critical.** It must check signatures (as Tauri's updater does
  with minisign) and roll back a runtime that fails to start.
- **Automate the build.** Watch Firefox release tags, then rebase the patch set, build, run the
  relevant tests, sign, notarize and publish. A person is needed only when a rebase or test fails.
- **Upstreaming makes it hands-off.** If Mozilla published macOS GeckoView builds with each Firefox
  release (as it does for Android), CI would only re-sign and publish them. Firefox.app's own
  Gecko can't be reused: it's built for the browser, lacks these entry points, has unstable
  internals and is signed by Mozilla.

Limits: the Mac App Store forbids downloaded executable code, so a store build would bundle Gecko.
On Android, Google Play forbids it too, so a Gecko update is an app update. Mozilla already
publishes GeckoView builds, so that's an automated version bump and release.

The fallback is to bundle Gecko and make Thunderbolt releases cheap (automated build plus Tauri's
auto-updater). It's simpler, but every Firefox security release becomes a Thunderbolt release.

### Suggested next step

If the update cadence is acceptable, the next piece is the host API (host item 1): port the iOS
Swift `GeckoSession` delegates, starting with prompts so `<select>` works, and wire one session
into Thunderbolt's real sidebar. That is also the point to re-run the sandbox check and Gecko's
widget tests on the new embedding, and to show the Gecko changes to Mozilla. Alongside it, try software
WebRender on low-end and high-resolution Macs. It is the one lever found that roughly halves
Gecko's extra memory (see "Where the GPU process memory goes").

## Log

- 2026-12-04: research above. Stage 0 done: stock Firefox 164 builds in 23 min on an M5 Pro and
  renders a page. Stage 1 `mobile/macos` target compiles; working through packaging steps.
- 2026-12-07: stage 1 builds. Stage 2 renders a page in a host-owned window. Stage 3 verified
  per-site processes and kernel sandboxing. Stage 4: Gecko renders inside a Tauri window, in
  process, with the sandbox intact. Then focus, painting, layout and quitting fixed and verified
  in the running app. Edit commands inside Gecko remain open. Stage 5 written up above.
  Release build measured against a WKWebView baseline: +182 ms to first page, +157 to +382 MiB
  (mostly Gecko's GPU process), 276 MiB on disk for Apple Silicon.
  GPU process memory traced: GPU driver memory, mostly not attributed to WebRender, and below
  Firefox's own. Software WebRender cuts it to about 80 MiB, with no scrolling or CPU cost on an
  M5 Pro.
  Gecko now starts late, inside the running Tauri app, so the window is as fast as WKWebView's.
  The host-side workarounds became Gecko API (host-view embedding, host window focus and
  occlusion), and the Edit menu and its shortcuts work in web content. `<select>` needs a host
  prompt delegate.
