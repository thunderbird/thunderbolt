# The Tauri Shell

Desktop and mobile builds run the same React bundle as the web app inside a Tauri 2 webview. The
Rust crate lives in [src-tauri/](../../../src-tauri).

| File                                                                                  | What lives there                                                          |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`src-tauri/src/lib.rs`](../../../src-tauri/src/lib.rs)                               | App builder: plugin registration, invoke handlers, per-platform setup     |
| [`src-tauri/src/commands.rs`](../../../src-tauri/src/commands.rs)                     | Window visibility, interface style, OAuth and CLI invoke commands         |
| [`src-tauri/src/tray.rs`](../../../src-tauri/src/tray.rs)                             | Process-owned desktop tray, menu and close handler                        |
| [`src-tauri/src/mcp_server.rs`](../../../src-tauri/src/mcp_server.rs)                 | Local read-only MCP listener on `127.0.0.1:17430` (desktop)               |
| [`src-tauri/src/oauth_server.rs`](../../../src-tauri/src/oauth_server.rs)             | One-shot loopback HTTP server for desktop OAuth/SSO redirects             |
| [`src-tauri/src/cli_installer.rs`](../../../src-tauri/src/cli_installer.rs)           | Download, checksum-verify and install of the standalone `thunderbolt` CLI |
| [`src-tauri/src/platform_utils.rs`](../../../src-tauri/src/platform_utils.rs)         | An inlined Tauri plugin whose commands Android overrides in Kotlin        |
| [`src-tauri/capabilities/default.json`](../../../src-tauri/capabilities/default.json) | Permission manifest. A command the frontend can call must be listed here. |
| [`src-tauri/tauri.conf.json`](../../../src-tauri/tauri.conf.json)                     | Base window, CSP, bundle, deep-link and updater config                    |

Thin by design: native window and tray lifecycle, the OAuth loopback port, the CLI installer, Android window
insets. No business logic, no native database plugin (shipped builds keep everything in PowerSync's
wa-sqlite in the webview), no native HTTP client the frontend can reach. `reqwest` compiles into
every build but only `cli_installer` uses it.

## The invoke commands

[`lib.rs`](../../../src-tauri/src/lib.rs) registers the application commands below. Plugin commands
are registered separately.

| Command                       | Platforms                                 | Purpose                                                                                                | Caller                                                                                                                                                                                       |
| ----------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize_tray`             | desktop only                              | Creates the native tray once, or refreshes its translated Show/Quit labels                             | [`src/lib/tray.ts`](../../../src/lib/tray.ts)                                                                                                                                                |
| `show_main_window`            | desktop (no-op on mobile)                 | Restores, unminimizes and focuses `main`, including its taskbar/Dock icon                              | Native tray menu in [`tray.rs`](../../../src-tauri/src/tray.rs); second-launch and macOS Dock callbacks in [`lib.rs`](../../../src-tauri/src/lib.rs)                                         |
| `hide_main_window`            | desktop (no-op on mobile)                 | Hides `main` and its taskbar/Dock icon                                                                 | Native close handler in [`tray.rs`](../../../src-tauri/src/tray.rs)                                                                                                                          |
| `set_interface_style`         | iOS (no-op else)                          | Sets `overrideUserInterfaceStyle` on every window scene so keyboard and system UI follow the app theme | [`src/lib/theme-provider.tsx`](../../../src/lib/theme-provider.tsx)                                                                                                                          |
| `start_oauth_server`          | desktop (mobile signs in over deep links) | Binds the loopback listener and returns the port                                                       | [`oauth-loopback.ts`](../../../src/lib/oauth-loopback.ts), [`sso-loopback.ts`](../../../src/lib/sso-loopback.ts), [`mcp-oauth-loopback.ts`](../../../src/lib/mcp-auth/mcp-oauth-loopback.ts) |
| `install_thunderbolt_cli`     | macOS arm64, Linux                        | One-click install of the prebuilt CLI into `~/.local/bin`                                              | [`src/lib/cli-install.ts`](../../../src/lib/cli-install.ts)                                                                                                                                  |
| `mcp_respond`                 | desktop                                   | The webview's reply to one forwarded MCP request                                                       | [`bridge.ts`](../../../src/mcp-server/bridge.ts)                                                                                                                                             |
| `mcp_server_status`           | desktop                                   | Reports enabled, running, port, error and token                                                        | [`use-thunderbolt-mcp-state.ts`](../../../src/components/settings/agents/thunderbolt-mcp/use-thunderbolt-mcp-state.ts)                                                                       |
| `mcp_server_set_enabled`      | desktop                                   | Persists the flag and starts or stops the listener                                                     | Same hook                                                                                                                                                                                    |
| `mcp_server_regenerate_token` | desktop                                   | Replaces the bearer token                                                                              | Same hook                                                                                                                                                                                    |

`set_interface_style` is iOS-only, not "mobile": Android keyboards follow the system dark-mode
setting and cannot be overridden per app.

### Native tray and window lifecycle

[`TrayManager.initIfSupported()`](../../../src/lib/tray.ts) sends translated menu labels on desktop
and awaits native initialization. Rust owns `main-tray`, its menu and its callbacks for the app
process lifetime. Repeated initialization refreshes labels without adding icons or handlers,
including across frontend HMR and full webview reloads. The frontend holds no tray resources.

The native close handler is installed only after tray creation succeeds; if creation fails, boot
continues with normal window closing. Show restores the same window from the tray menu, a second
launch or a macOS Dock reopen event; Quit exits the process. Each hide/restore operation runs as one
main-thread task so its window, taskbar and Dock changes cannot interleave. The `show_main_window`
and `hide_main_window` commands return after dispatch, with operation failures logged on the main
thread; `initialize_tray` waits for completion and propagates failures to the startup boundary.

### Thunderbolt MCP listener

[`mcp_server.rs`](../../../src-tauri/src/mcp_server.rs) serves a read-only MCP endpoint on `127.0.0.1:17430` when the user turns it on in Settings → Agents. It checks the Host, Origin, path, bearer token, method and size limits, then emits `mcp-request` to `main` and waits up to 30 seconds for `mcp_respond`. Data access happens in the webview. The flag and token live in `<app_data_dir>/thunderbolt-mcp.json`. Full design: [thunderbolt-mcp.md](thunderbolt-mcp.md).

### How the OAuth loopback server works

1. Binds `127.0.0.1` on one of three ports: `17421`, `17422`, `17423`.
2. Waits for a well-formed browser redirect with the listener's local Host header. For SSO,
   the callback must also carry exactly one `client_state` matching the sign-in attempt.
   Malformed or unrelated requests receive a 400 response without consuming the listener.
3. Serves an "Authentication Complete" page for the accepted callback.
4. Emits an `oauth-callback` event to the frontend and releases the port.

All three ports must be registered as redirect URIs in the provider's console; see
[self-hosting/configuration.md](../../self-hosting/configuration.md).

- **Non-blocking accept loop with a 305-second deadline**
  ([`src-tauri/src/oauth_server.rs`](../../../src-tauri/src/oauth_server.rs)): five seconds past
  the frontend's five-minute timeout, so the frontend resolves first, and an abandoned flow frees
  the port instead of leaking a thread forever.
- **Stray probes do not emit `oauth-callback` or end the flow.** Each request has at most two
  seconds to supply complete headers, within a 64 KiB budget that accommodates cookies shared
  across localhost ports. A rejected request leaves the listener available for the real redirect.
- **Accept errors retry within the same deadline.** Interrupted accepts, aborted connections,
  and temporary resource exhaustion do not end the flow. Retries pause briefly to avoid spinning;
  the first non-`WouldBlock` error is logged without request contents.
- **Why loopback:** the app has no `http(s)` origin a provider will redirect to. `bind_to_port`
  errors rather than picking a random port, since an unregistered redirect URI fails unreadably.
- **Local processes can reach the loopback port** (RFC 8252 §8.3). SSO validates its attempt nonce
  before accepting either a token or an IdP error. Other OAuth flows still validate the provider's
  state in the frontend, and PKCE blocks token theft because the verifier never leaves it.

### Tinfoil sign-in on mobile

Tinfoil uses the same verified HTTPS app link as Google and Microsoft:
`https://app.thunderbolt.io/oauth/callback`. The mobile shell opens the system browser with PKCE;
it does not run the desktop loopback server. The existing `deep-link` configuration covers both
iOS Universal Links and Android App Links, so this flow needs no new scheme or native permission.

[`tinfoil-mobile-auth.ts`](../../../src/lib/tinfoil-mobile-auth.ts) persists the pending nonce,
verifier, setup context, and connection revision in device-local storage for ten minutes. That
lets authorization resume after the OS terminates the app. The callback must match the exact
HTTPS URL and pending nonce. It consumes the pending record and hands one in-memory exchange to
the original onboarding or Connections surface through `/oauth/tinfoil`. Explicit cancellation
clears the record; an ordinary unmount preserves it. The existing connection revision and model
save transaction reject a return after disconnect. Tokens use the existing local Tinfoil session
store. Provider callback URLs and errors are never logged.

The global deep-link listener subscribes before reading startup links, deduplicates OAuth states,
and cleans up listeners even when native registration finishes after unmount. The callback route
remounts setup so a return to an already-open screen also resumes correctly. Browser popups and
desktop loopback authorization retain their existing relay.

**Registration check (2026-11-05):** Tinfoil's public authorization-info endpoint returned HTTP 200,
client name `Thunderbolt`, product `thunderbolt`, `verified: true`, the exact mobile redirect, and
both requested scopes for this unauthenticated GET:

```text
https://api.tinfoil.sh/oauth/authorize/info?client_id=oauthc_SDVdLmN2tIicRCMaqNGijBTNKZceSmEjwolKnycjrypWSCvN&redirect_uri=https%3A%2F%2Fapp.thunderbolt.io%2Foauth%2Fcallback&response_type=code&scope=inference%3Aapi%20offline_access
```

This verifies provider registration without signing in or granting access. A full device smoke test
still requires a signed build whose app association is installed, a Tinfoil account, and consent:
connect from onboarding and Connections, return with the app alive and after OS termination,
then verify inference and search. Cancel and retry once, and confirm an old callback after disconnect
cannot reconnect the account. Unit tests cover nonce/URL validation, expiration, cancellation,
single exchange, StrictMode replay, routing, listener cleanup, and the transactional save guard.

### Home-screen widget (Android)

`AskWidgetProvider.kt` draws an "Ask Thunderbolt" bar with `RemoteViews`. It is launcher-only
on purpose: the launcher, another app, draws `RemoteViews` content on the home screen, so the
widget shows no account data, not even chat titles.

A tap sends an explicit `VIEW` intent for `thunderbolt://widget/new-chat` to `MainActivity`.
The Android deep-link plugin forwards a URL to JS only when it matches a
`plugins.deep-link.mobile` entry, so
[`tauri.android.conf.json`](../../../src-tauri/tauri.android.conf.json) declares the
`thunderbolt` scheme with host `widget`. It lives there, not in `tauri.conf.json`, because on iOS
the plugin turns every non-App-Link entry into a `CFBundleURLTypes` scheme and forwards every
opened URL without filtering. The merge replaces the `mobile` array, so the Android file repeats
the `https` App Link entry; change both together.

That entry also registers a regular intent filter, so any app or page can open the link. The
handler therefore treats it as untrusted. `isNewChatWidgetLink` in
[`use-deep-link-listener.ts`](../../../src/hooks/use-deep-link-listener.ts) accepts the exact URL
only, compared as a string because WebViews older than Chromium 130 parse custom-scheme URLs
without a host. The OAuth and verify-link parsers require `https:`, so a `thunderbolt://` URL can
never reach them. A match calls `useCreateNewChat`, the same path as the in-app New Chat button,
which asks the composer to take focus. The composer closes the mobile drawer first, since a tap
can arrive with it still open and the open drawer makes the composer `inert`. The drawer returns
focus to its trigger only when focus is still inside it (`shouldReturnFocusToTrigger`), so it
does not take focus back from the composer. On a cold start the page has had no user gesture, so
Android WebView won't raise the keyboard for that focus; the composer asks for it through the
native `show_keyboard` command (`src/lib/show-android-keyboard.ts`).
Its `chat_new_clicked` event carries `source: 'widget'`.

The plugin's `getCurrent()` keeps returning the last link it received and never clears it, so the
listener records a fingerprint of the last batch it handled in `sessionStorage` and skips a startup
batch that matches. Otherwise a page reload (reset database, change server, sign-in) would replay
it, while a different link that arrived during the reload is still handled. The fingerprint keeps
each link's scheme, host, path and OAuth `state` (already in `localStorage`). A magic-link verify
URL also gets a SHA-256 of its query, which tells apart links that differ only in their code (the
backend reuses the challenge for a resent code); the random `challengeToken` in that query keeps the
hash from being reversed or guessed, so no other link's query is hashed. Codes, OTPs, email
addresses and tokens are never stored as they arrived. A repeat of an identical link, such as a
second widget tap, during a reload cannot be told apart and is skipped.

Widget strings live in Android resources, not the Lingui catalogs: `res/values/strings.xml` plus a
`values-<locale>` folder for each shipped locale (`de`, `es`, `fr`, `ja`, `pt-rBR`). Add a folder
when the app gains a locale. They follow the system language, not the in-app language setting.

Dev builds have no widget: the dev overlay empties `mobile`, and `make dev-android` regenerates
`gen/android` without the hand-maintained files. To exercise the route, build the
prod-identifier debug APK (`bun tauri android build --debug --apk`) and run
`adb shell am start -a android.intent.action.VIEW -d thunderbolt://widget/new-chat`.

### What the CLI installer does

1. Derives download URLs from the running app's version and the naming scheme
   [`.github/workflows/cli-release.yml`](../../../.github/workflows/cli-release.yml) publishes.
2. Fetches `SHA256SUMS` _first_, so a release predating the CLI pipeline 404s before any binary
   downloads.
3. Verifies the digest.
4. Writes the binary `0755` via a same-directory temp file plus atomic rename.

Failures are typed ([`CliInstallError`](../../../src-tauri/src/cli_installer.rs#L41)); `unsupported`
and `notPublished` drive the UI's "build from source instead" fallback rather than a retry. Release
details: [RELEASE.md](../../../RELEASE.md).

**The checksum catches transport corruption only.** Binary and manifest share a host and TLS
channel, so whoever could swap one could swap the other. There is no code signature, and
`strip_quarantine` drops the macOS quarantine xattr so Gatekeeper never assesses it. A detached
signature over the manifest is the known follow-up; the module header repeats this caveat, keep
both in sync.

### `platform-utils`: one plugin, two implementations

[`platform_utils.rs`](../../../src-tauri/src/platform_utils.rs) declares an inlined plugin exposing
these commands:

| Command                                                  | Answered by                        | What it does                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_android_insets`                                     | Rust on all platforms              | Returns `None`, so the page keeps its CSS safe-area defaults.                                                                                                                                                                                                                                                                                                        |
| `set_bar_color`                                          | Rust on all platforms              | Returns `Ok(())` without changing the system bar icons.                                                                                                                                                                                                                                                                                                              |
| `save_to_downloads`                                      | Rust on desktop; Kotlin on Android | Saves into Downloads for [`download.ts`](../../../src/lib/download.ts). Desktop marks the file as downloaded first; Android writes through MediaStore off the main thread and needs Android 10. iOS has no handler and saves through plugin-fs                                                                                                                       |
| `begin_save`, `append_save`, `finish_save`, `abort_save` | Rust on desktop; Kotlin on Android | The chunked save behind the backup archive, for [`save-sink.ts`](../../../src/lib/save-sink.ts). Desktop creates and marks the file in Downloads, then takes raw chunks with the save id in `X-Save-Id`; A webview reload aborts the saves it began. Android writes a pending MediaStore item from base64 chunks and needs Android 10. iOS appends through plugin-fs |
| `copied_files`                                           | Rust on Linux only                 | Lists the regular files in `x-special/gnome-copied-files` (path, name, size). Grants no plugin-fs scope                                                                                                                                                                                                                                                              |
| `read_copied_file`                                       | Rust on Linux only                 | Returns the raw bytes of one file the last `copied_files` call listed, up to the composer's 25 MB cap. Refuses any other path                                                                                                                                                                                                                                        |

- **Tauri calls Rust first.** The Rust handler registers both display commands on all platforms,
  so these calls never reach `getAndroidInsets` or `setBarColor` in Kotlin. It registers the file
  save commands only on desktop, so Android forwards those calls to `PlatformUtilsPlugin.kt`.
- **A failed save rejects with `{ code, message }`** on both sides; `message` is the OS text, for the
  console only. `saveErrorMessage` in `download.ts` maps `names_taken`, `mark_failed`,
  `no_downloads_folder` and `needs_android_10` to their own words, and `no_space` too, which the browser's
  full-storage error gets in `toSaveError`. A `write_failed` save is explained from its OS text, as plugin-fs
  errors on iOS are. `not_a_file_name` (names are made safe before any save) and `no_open_save` (a chunked
  save that already ended, which a cancel treats as discarded) get the generic message.

On Android 15 and later, `MainActivity.resizeAboveKeyboard` reserves space for system bars, the
display cutout and the keyboard before passing the remaining insets to the WebView. Applying
the full window insets in [`useSafeAreaInset`](../../../src/hooks/use-safe-area-inset.ts) would
count the bars twice. The activity sets icon contrast based on the native DayNight window
background. When the web theme changes, the call to
[`setAndroidBarColor`](../../../src/lib/set-android-bar-color.ts) leaves those icons alone.

Command names are declared twice on the Rust side: `generate_handler!` and
[`build.rs`](../../../src-tauri/build.rs), whose `InlinedPlugin` mints the allow-all-commands
`platform-utils:default` permission. Kotlin declares the camelCase counterparts (`getAndroidInsets`,
`setBarColor`, `saveToDownloads`, `beginSave`, `appendSave`, `finishSave`, `abortSave`) at exactly the package path `register_android_plugin` names; a mismatch is a runtime
`ClassNotFoundException: net.thunderbird.thunderbolt.PlatformUtilsPlugin`, not a build error.
Android specifics and the `gen/android` re-init trap:
[development/mobile-setup.md](../development/mobile-setup.md).

## Plugins and the capability manifest

| Scope                   | Plugins                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Every target            | `process`, `fs`, `opener`, `os`, `deep-link`, `haptics`, `updater`, `store`, `platform-utils`, `http`, `navigation-guard` (see below) |
| Desktop only            | `single-instance`. Its handler shows and focuses the existing `main` window, so a second copy raises the first.                       |
| `debug_assertions` only | `devtools`                                                                                                                            |

Registration is not enough.
[`capabilities/default.json`](../../../src-tauri/capabilities/default.json) is the allowlist the webview
is held to, scoped to `webviews: ["main"]` so child previews inherit no native permissions. A command or window operation that works in a scratch
build and fails in the app is almost always missing an entry there.

Tauri injects the IPC bridge into every webview, including the browser panel's
`sidebar-webview-<uuid>` previews, and on some platforms into their frames too
([tauri#16653](https://github.com/tauri-apps/tauri/issues/16653)),
so three layers keep a preview's calls refused: that label rule, the ACL's origin check (a
capability with no `remote` block applies to local app origins only) and the navigation guard
below, which keeps previews off those origins.
[`tests/capability_policy.rs`](../../../src-tauri/tests/capability_policy.rs) keeps the first two
from slipping: it fails CI on a non-JSON file under `capabilities/`, a `remote` block, a `windows`
key, a webview label other than an exact `main`, an inline capability in a `tauri*.conf.json`, or
an `add_capability` call in the Rust sources.

- **The app's own commands are granted to `main` only.** Without an app ACL manifest, Tauri checks
  custom commands only for remote origins, so any webview on a local URL could call
  `install_thunderbolt_cli` or `start_oauth_server`. [`app_commands.rs`](../../../src-tauri/src/app_commands.rs)
  lists them, `build.rs` declares that list with `AppManifest`, and `default.json` grants each
  `allow-<command>` to `main`. A new command goes in `generate_handler!`, that list and the
  capability; one missing from the list is refused everywhere.
- **Frames inside `main` get none of `main`'s commands.** Android WebView and WebView2 run Tauri's
  IPC scripts in every frame, so a mini app frame (or a script or frame inside it) can call
  `invoke`. What stops it is the request URL: the engine reports the calling frame's own origin, or
  `about:blank` for an opaque one, Tauri judges that as remote, and `default.json` grants nothing to
  remote URLs. On Android that needs wry 0.57.2 or later, which `Cargo.toml` sets as a floor; older
  wry sent `main`'s URL for every frame. [`frame_origin_acl.rs`](../../../src-tauri/src/frame_origin_acl.rs)
  pins the ACL side, so never add a `remote` entry to `main`'s capability without revisiting it.
- **The `navigation-guard` plugin** ([`navigation_guard.rs`](../../../src-tauri/src/navigation_guard.rs))
  keeps previews on web pages and `main` on the app, on every platform:
  - Previews may load http(s), `about:blank`/`about:srcdoc`, `blob:` and `data:`, and never the
    app: `tauri:`, `asset:`, `http(s)://tauri.localhost`, any other `*.localhost` host (Windows and
    Android serve app protocols there) or the dev server.
  - On Linux previews get no http(s) at all. WebKitGTK cannot tell which frame sent an IPC
    message, so the frontend opens external links in the system browser instead.
  - The same applies where the system engine no longer gets security updates. See
    [Browser panel engine cutoff](#browser-panel-engine-cutoff).
  - `main` may load only app content (bundled origins, or the dev server under `tauri dev`).
    Tauri's hook gets only the URL, and WebKit and Android WebView also ask it about iframe loads,
    so outside Windows it has to let http(s) through for mini-app frames. The top-level check then
    runs on commit: page-load events fire for the main frame only, and a `main` that commits to
    anything but app content is sent back to the app entry page. On Windows, WebView2 asks only
    about top-level navigations, so they are refused before they load.
  - On Linux a commit is too late: the page has already run its first scripts, with Tauri's IPC.
    So `main` also drops every main-frame response that is not `tauri://localhost` (or the dev
    server under `tauri dev`), before its document is created. An attachment
    (`Content-Disposition: attachment`) never becomes a document, so it is still downloaded, as
    WebKit does by default. On a link that leaves the app, the context menu has no "Open Link" or
    "Open Link in New Window", which would do nothing. The frontend keeps such links out of the
    webview in the first place: [`intercept-links.ts`](../../../src/lib/intercept-links.ts)
    handles clicks and drops middle clicks, and links from untrusted content get
    `target="_blank"`. The [native smoke](../../../e2e/native-smoke/linux.ts) middle-clicks a link
    in a PDF and navigates `main` by script, and checks that the external page never runs.
- The `http:default` scope allows arbitrary HTTP/HTTPS hosts, ports and paths (including IPv6); no other schemes are allowed.
  Accepted risk: scripts in the main webview can invoke CORS-free native HTTP directly and read any reachable public, loopback, private or link-local service, including metadata endpoints; Cloud Proxy and `createProxyFetch` are routing policy, not IPC security boundaries, and preview webviews are excluded.
- **`devtools` needs a crypto provider first.** Its `reqwest`/rustls stack panics on its first HTTPS
  call on iOS dev builds with no process-default provider, so
  [`src-tauri/src/lib.rs:55`](../../../src-tauri/src/lib.rs#L55) installs
  `rustls::crypto::aws_lc_rs::default_provider()` _before_ registering it. Release builds exclude
  the plugin; the install is idempotent, and `cli_installer` does the same.

## Per-platform window and webview setup

| Platform       | What the shell does                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS          | Transparent window with native blur: `transparent`, `windowEffects: hudWindow`, `titleBarStyle: Overlay`, `hiddenTitle`, shifted `trafficLightPosition`, plus `macOSPrivateApi` (needed by the transparency) in the base config |
| Windows, Linux | Frameless: `set_decorations(false)` in the setup hook; the frontend paints minimize/maximize/close in the top-right                                                                                                             |
| iOS            | Forces `setOpaque(true)` on the WKWebView ([`src-tauri/src/lib.rs:111`](../../../src-tauri/src/lib.rs#L111))                                                                                                                    |
| Linux          | Sets `JSC_useOMGJIT=false` before the webview is created, and turns on native drag-drop in `tauri.linux.conf.json` (see below)                                                                                                  |
| Desktop (all)  | `tauri.conf.json` sets `visible: false` on `main`; [`src/app.tsx`](../../../src/app.tsx) calls `getCurrentWindow().show()` after React mounts (any Tauri build), so no white flash ahead of the theme                           |

On Linux, WebKitGTK shows a file dragged in from the OS only as `text/uri-list` text, so the composer
takes the paths from Tauri's drag events (`use-native-file-drop.ts`). Files copied in a file manager
paste through `copied_files` in `platform_utils.rs`, which reads only `x-special/gnome-copied-files`
and never `text/uri-list`, where any page can put a `file://` path. It lists the regular files with
their sizes and opens nothing to plugin-fs; the composer reads a file through `read_copied_file`
only after the count, type and size checks pass, one at a time, and that command reads only a path
the listing named, up to the composer's size cap. A dropped file instead is opened to plugin-fs by
the drop handler, as plugin-fs does for a window-level drop, and the composer stats it first
(`fs:allow-stat`). A path that is not a regular file (folder, device, pipe) is skipped, and a read
the OS refuses shows in the attachment notice. The native handler takes dragged links too, so the composer types http(s) ones at
the caret, with no drop hint. When a paste brings no copied files and its `text/plain` reads empty,
the composer pastes only the http(s) links from its `text/uri-list`, as text.

Declarative half: [`tauri.macos.conf.json`](../../../src-tauri/tauri.macos.conf.json) and
[`tauri.linux.conf.json`](../../../src-tauri/tauri.linux.conf.json), merged over the base config
automatically by filename. Each repeats the whole window, because the merge replaces the `windows`
array. Imperative half: `lib.rs` `setup` blocks.
`tauri.dev.conf.json` is a third overlay the `tauri:dev:*` scripts pass explicitly, changing only
product name and bundle identifier (`.dev`, so dev and prod coexist on a phone) and emptying
deep-link and updater config. It merges after the platform files, so its empty deep-link list also
replaces the widget entry in `tauri.android.conf.json`.

- **macOS transparency is macOS-only on purpose:** a transparent WebView2 window breaks compositing
  on Windows (dead scrollbars). [`src/index.tsx`](../../../src/index.tsx) adds `mac-vibrancy` before
  first render so the body is transparent and only the sidebar reads as glass, the content pane
  staying opaque. `state: followsWindowActiveState` flattens the blur on an inactive window.
- **Frameless controls:** [`window-controls.tsx`](../../../src/components/window-controls.tsx), gated
  on `isFramelessControlsPlatform()`. A fixed overlay, not a layout strip, so it cannot alter the
  `h-svh` content height; surfaces whose controls reach that corner reserve
  `--window-controls-width`. Close calls `close()`, which the native tray's `CloseRequested` handler
  intercepts to hide instead of quit. macOS uses `titleBarStyle: Overlay` instead:
  `decorations: false` would strip the native traffic lights.
- **iOS is forced opaque** even though `transparent` lives only in the macOS overlay, leaving it
  opaque already. A non-opaque webview lets the root view controller's `systemBackgroundColor` bleed
  through the status-bar and home-indicator safe areas, painting a white status bar over the light
  theme instead of `--color-background`.
- **`JSC_useOMGJIT=false`** disables only the OMG tier of WebKitGTK's optimizing WASM JIT (baseline
  stays on). That tier leaks native memory recompiling wa-sqlite's module, used here by PowerSync
  through `IDBBatchAtomicVFS`, eventually OOM-killing the web process. Set it before the webview is
  created, since WebKitGTK reads `JSC_*` at its own init. Tracked at
  [webkit.org bug 319572](https://bugs.webkit.org/show_bug.cgi?id=319572); remove when it lands.

### Browser panel engine cutoff

The browser panel shows arbitrary sites in the system web engine, so it is offered only where that
engine still gets security updates. Elsewhere links open in the system browser, as they do on Linux,
and Preferences does not offer **Sidebar**.

| Platform | Engine                                          | Floor                                                          |
| -------- | ----------------------------------------------- | -------------------------------------------------------------- |
| macOS    | WKWebView, the system WebKit, patched by Safari | macOS 15 (Sequoia); Safari 27.2 covers Sequoia and Tahoe       |
| Windows  | WebView2 Evergreen, patched with Edge           | Runtime 156, the oldest Edge channel patched (Extended Stable) |

The check runs twice. [`src/lib/browser-panel.ts`](../../../src/lib/browser-panel.ts) hides the option
and routes clicks: macOS from `@tauri-apps/plugin-os` `version()`, WebView2 from the `Edg/` token of
the main webview's user agent. [`engine_support.rs`](../../../src-tauri/src/engine_support.rs) makes
the `navigation-guard` refuse http(s) in every preview, so a frontend bug still cannot load a site in
an unpatched engine: macOS from `os_info`, WebView2 from `tauri::webview_version()`. An unreadable
version counts as unpatched. The app's `minimumSystemVersion` (10.15) is unchanged. Everything else in
the app renders only bundled content, so older macOS keeps working without the panel.

**Moving the floor.** Both files hold the same two constants; change them together.

- macOS: when a Safari release on [Apple's security releases page](https://support.apple.com/en-us/100100)
  drops a macOS, raise `oldestPatchedMacosMajor` and `OLDEST_PATCHED_MACOS_MAJOR` to the oldest macOS
  it still lists. Apple usually does this each September, when a new macOS ships.
- Windows: when Microsoft moves Extended Stable on the
  [Edge security release notes](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-relnotes-security),
  raise `oldestPatchedWebView2Major` and `OLDEST_PATCHED_WEBVIEW2_MAJOR` to its major. Evergreen
  runtimes update with Edge, so this only affects machines whose updates are held back.
- Update the pins in `src/lib/browser-panel.test.ts` and the table above in the same change.

## Native HTTP

`tauri-plugin-http` is registered unconditionally on desktop and mobile. Its `cookies` feature
is disabled so it has no persisted cookie jar; HTTP/2, charset handling and macOS system proxy configuration remain enabled. TLS verification
uses both OS certificates and bundled public roots (Android can have an empty native store).

Native requests carry no `Origin`, like proxied ones. Without the plugin's `unsafe-headers` feature it stamps
the webview origin (`tauri://localhost`, `http://tauri.localhost`) on every request, and MCP servers that
validate `Origin` against DNS rebinding, such as Metabase, answer 403. With the feature on,
`src/lib/native-fetch.ts` sends an empty `Origin` and the plugin strips it. The feature also lets webview
scripts set other forbidden headers such as `Cookie`; that adds nothing to the accepted native-HTTP risk above.

`createProxyFetch` reads `proxy_enabled` for each request. OFF (or absent) sends provider traffic
directly from the device; ON opts into the backend universal proxy for non-loopback targets.
Loopback models and HTTP/SSE MCP servers always connect directly on desktop and mobile.
Native failures never retry through the backend. See
[native redirect policy](universal-proxy.md#hosted-and-standalone). A signed-out user proxying
non-loopback traffic gets backend 401s until they turn Use Cloud Proxy off or sign in.
Remote ACP WebSockets follow the same rule. With the toggle on, non-loopback external agents need
public `wss://` addresses. LAN agents need a `wss://` address with Use Cloud Proxy off. Plain `ws://`
works only for a local bridge at its default port (`8839`) on the same computer as the desktop app.
Tinfoil uses its attested client.

Custom loopback models connect directly through `src/lib/fetch.ts`: browser fetch by default, or native HTTP on Tauri when Use Native Fetch is on.

## Platform detection in the frontend

[`src/lib/platform.ts`](../../../src/lib/platform.ts) predicates that look interchangeable and are not.

| Predicate                       | Tauri desktop             | Tauri iOS/Android | Desktop browser  | Mobile browser   | Use it for                                          |
| ------------------------------- | ------------------------- | ----------------- | ---------------- | ---------------- | --------------------------------------------------- |
| `isTauri()`                     | ✅                        | ✅                | ❌               | ❌               | "is there a native shell at all"                    |
| `getPlatform()`                 | `macos`/`windows`/`linux` | `ios`/`android`   | `web`            | `web`            | the raw switch                                      |
| `isDesktop()`                   | ✅                        | ❌                | ❌               | ❌               | desktop OS _under Tauri_ (web reports `web`)        |
| `isMobile()`                    | ❌                        | ✅                | ❌               | ❌               | native mobile shell                                 |
| `isTauriDesktop()`              | ✅                        | ❌                | ❌               | ❌               | desktop-only chrome and layout forcing              |
| `isMacDesktop()`                | macOS only                | ❌                | ❌               | ❌               | traffic-light clearance, vibrancy, window theme     |
| `isFramelessControlsPlatform()` | Windows/Linux             | ❌                | ❌               | ❌               | frontend-painted caption buttons                    |
| `isWebMobilePlatform()`         | ❌                        | ❌                | ❌               | ✅               | mobile-web-only UI (install banners, viewport lock) |
| `isWebDesktopPlatform()`        | ❌                        | ❌                | ✅               | ❌               | "download the app" affordances                      |
| `isIosPlatform()`               | ❌                        | iOS only          | ❌               | iOS/iPadOS       | WebKit/iOS quirks regardless of shell               |
| `useIsMobile()`                 | ❌ (always)               | viewport < 768px  | viewport < 768px | viewport < 768px | layout decisions                                    |
| `useIsNativeMobile()`           | ❌                        | viewport < 768px  | ❌               | ❌               | safe areas and keyboard insets                      |

Two families. Tauri-native predicates read `@tauri-apps/plugin-os`, and `getPlatform()` returns
`'web'` unless `'isTauri' in window`, so all are false in any browser, phone included. `web*`
predicates mirror it: `getWebOsPlatform()` returns `'unknown'` whenever `isTauri()`. Neither family
says anything about the viewport.

- **`useIsMobile()` is false on Tauri desktop however narrow the window**
  ([`src/hooks/use-mobile.ts:18`](../../../src/hooks/use-mobile.ts#L18)): `minWidth: 500` lets the
  window go well under the 768px breakpoint, which would otherwise flip the app to mobile layout.
  `src/index.tsx` adds a `force-desktop` class for the CSS half of the rule; keep them in step.
- **`isIosPlatform()` ORs the Tauri-native and UA paths**, what a WebKit-specific workaround (the
  Lockdown-Mode storage hint) needs and no other predicate covers. iPadOS 13+ wrinkle in
  `getWebOsPlatform`: iPads send a desktop "Macintosh" UA, so touch support tells them apart.
- **None of them throw without a DOM.** `getPlatform()` and `getWebOsPlatform()` guard `window` and
  `navigator`, so a bun test with no DOM gets the web/false answer. The hooks do need one:
  `useIsMobile` reads `window.matchMedia` through `useSyncExternalStore`.

### The database type

`getDatabaseType()` unconditionally returns `'powersync'`
([`src/lib/platform.ts:287`](../../../src/lib/platform.ts#L287)) and both callers
([`use-app-initialization.ts`](../../../src/hooks/use-app-initialization.ts),
[`src/lib/fs.ts`](../../../src/lib/fs.ts)) feed it straight into `getDatabasePath`, so that function's
`bun-sqlite` branch is dead. The `bun-sqlite` type survives for bun tests, which build a `Database`
at an explicit `:memory:` path ([`src/dal/test-utils.ts`](../../../src/dal/test-utils.ts)) and never
call `getDatabasePath`. Do not hang runtime behaviour off the database type; it never varies by
platform.

## Artefacts that are not live configuration

- `src-tauri/.env.example`: `IMAP_*` variables and an `INPUT_FILE` for a feature that does not
  exist. Nothing in `src-tauri/src` or `Cargo.toml` mentions IMAP.
- `src-tauri/test-embeddings.js`: Tauri v1 `window.__TAURI__.tauri` API, invoking an `init_embedder`
  command the crate does not define.
- `dist-isolation` in `vite.config.ts`'s `server.fs.allow`, resolved against the repo root. No such
  directory exists and `tauri.conf.json` declares no isolation pattern.

## Related documents

- [development/mobile-setup.md](../development/mobile-setup.md): iOS/Android toolchains, committed
  `gen/` trees, hand-maintained native sources.
- [features/webview.md](../../features/webview.md): embedded `WebView` sidebar, per-platform engine
  behaviour.
- [features/tauri-signing-keys.md](../tauri-signing-keys.md),
  [dev-tooling/local-cdn-for-app-update-testing.md](../dev-tooling/local-cdn-for-app-update-testing.md):
  updater signing, testing the update flow end to end.
- [RELEASE.md](../../../RELEASE.md): desktop/mobile release workflows, CLI release pipeline.
