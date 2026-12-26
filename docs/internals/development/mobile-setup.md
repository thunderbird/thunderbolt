# Mobile Setup

iOS and Android need native SDKs beyond `make setup`. `make doctor` checks for them and
prints the install commands.

## Quick Reference

| Command                    | Use                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `make dev-desktop`         | Desktop dev. Backend + Tauri shell. Avoids the `:1420` port collision from `make run` + `bun tauri:dev:desktop` together.  |
| `make dev-ios`             | iOS dev on the first **booted** simulator. Open Simulator.app first.                                                       |
| `make dev-android`         | Android dev. Re-inits `gen/android` for the dev identifier on every run ([details](#android-package-identifier-mismatch)). |
| `make build-desktop-local` | Local desktop release build, skipping the updater bundle (which needs `TAURI_SIGNING_PRIVATE_KEY`).                        |

## iOS

### Prerequisites

- **Xcode** 15+ with command-line tools (`xcode-select --install`).
- An **iOS Simulator runtime**: Xcode → Settings → Components.
- `make doctor` checks both.

### Running on a simulator

```bash
open -a Simulator                     # boot a simulator from your Xcode list
make dev-ios                          # targets the booted simulator by name
```

### Wi-Fi-paired iPhone gotcha

`tauri ios dev` auto-detects any **Wi-Fi-paired iPhone** and deploys to it even with the
cable unplugged; `xcodebuild` then fails with "developer disk image could not be mounted",
because the phone lacks device-development setup.

`make dev-ios` passes the booted simulator's **name** (`xcrun simctl list devices booted`,
parenthesised UDID stripped). Use the name, not the UDID: `tauri ios dev` matches by name,
and a UDID logs "Could not find an iOS Simulator matching …" then opens Xcode without
hosting the dev-options socket, breaking the build phase. The caveat is repeated above the
`dev-ios` recipe in the `Makefile`.

To default `bun tauri:dev:ios` to a simulator, unpair the phone in Xcode → Window → Devices
and Simulators → right-click → Unpair.

### First run

~10 min on a cold cache:

- Rust compile for `aarch64-apple-ios-sim` (or `aarch64-apple-ios` for device)
- Xcode workspace generation in `src-tauri/gen/apple/`
- Swift wrapper compile

Subsequent runs are incremental.

### iOS device / TestFlight

`make build-ios` requires Apple Developer signing certs and a provisioning profile. CI
handles release builds.

## Android

### Prerequisites

- **Android Studio** (https://developer.android.com/studio), which bundles Java 17 and the
  Android SDK.
- `ANDROID_HOME` pointing at the SDK. On macOS:
  ```bash
  export ANDROID_HOME=$HOME/Library/Android/sdk
  export PATH="$PATH:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator"
  ```
  Add to `~/.zshrc` (or `~/.bashrc`). `make doctor` checks `ANDROID_HOME` and `adb`.
- An **AVD** (Android Virtual Device) created and booted: Android Studio → Device Manager →
  Create Virtual Device. Pick a Pixel with a recent system image.
- `adb` on `PATH` (ships at `$ANDROID_HOME/platform-tools`).
- **NDK** via Android Studio → SDK Manager → SDK Tools → NDK (Side by side). Tauri picks it
  up automatically.
- **Rust Android targets**, installed automatically by `tauri android init`
  (`aarch64-linux-android`, `armv7-linux-androideabi`, `i686-linux-android`,
  `x86_64-linux-android`).

### Running

```bash
# 1. Boot an AVD (from Android Studio's Device Manager, or:)
emulator -avd Pixel_7_API_34 &

# 2. Once the emulator is running:
make dev-android
```

### Android package identifier mismatch

`tauri.conf.json` uses `net.thunderbird.thunderbolt` (prod); `tauri.dev.conf.json` overrides
it to `net.thunderbird.thunderbolt.dev` so both coexist on a phone. Tauri's `gen/android/` is
single-identifier, so switching configs requires a re-init, which `make dev-android` does on
every run. A following `make build-android` re-inits back to prod; that is normal.

The re-init rebuilds the scaffold: `dev-android-init` (`scripts/android-dev-init.sh`) runs
`rm -rf src-tauri/gen/android` before `tauri android init`, and that tree is committed (56
tracked files) with hand-maintained sources in it (next section). The script carries
`PlatformUtilsPlugin.kt`, the `MainActivity.kt` body and the manifest's voice-mode block into
the fresh scaffold, so the dev build keeps them. Anything else you hand-edit under
`gen/android` is lost; add it to the script. Restore the tree before committing, or the diff
swaps the prod-identifier scaffold for the dev one:

```bash
git checkout src-tauri/gen/android
git clean -fd src-tauri/gen/android
```

### Generated vs. hand-maintained native sources

`src-tauri/gen/android` is checked in despite being generated, because some files in it are
ours. Under `gen/`, `src-tauri/.gitignore` excludes only `/gen/schemas`; the rest is tracked
on purpose.

| File                                                                   | What is hand-maintained                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/src/main/java/net/thunderbird/thunderbolt/PlatformUtilsPlugin.kt` | The whole file: a `@TauriPlugin` exposing `getAndroidInsets`, `setBarColor`, `showKeyboard` (for `src/lib/show-android-keyboard.ts`), `saveToDownloads` (MediaStore save for `src/lib/download.ts`) and `beginSave`, `appendSave`, `finishSave`, `abortSave` (the chunked save behind `src/lib/save-sink.ts`). `src-tauri/src/platform_utils.rs` registers it with `register_android_plugin("net.thunderbird.thunderbolt", "PlatformUtilsPlugin")`, so the package path must match that literal. A command also registered in that file's Rust `generate_handler!` is answered by Rust and never reaches Kotlin, so `save_to_downloads` and the chunked-save commands are left out of it on Android and `show_keyboard` is left out entirely. |
| `app/src/main/java/net/thunderbird/thunderbolt/MainActivity.kt`        | The `onWebViewCreate` override that disables over-scroll and pins the WebView to the top, keeping keyboard layout on the JS `useKeyboardInset` / `--kb` path instead of native scroll-into-view. It also gives the WebView focus once attached, since touch mode assigns no initial focus and the keyboard cannot attach without it. On Android 15 and later, `resizeAboveKeyboard` keeps the WebView inside the space left by the keyboard and navigation bar.                                                                                                                                                                                                                                                                               |
| `app/src/main/AndroidManifest.xml`                                     | `RECORD_AUDIO` / `MODIFY_AUDIO_SETTINGS` plus the microphone feature (voice mode), the leanback entries (Android TV), the `FileProvider` block pointing at `res/xml/file_paths.xml`, and the `AskWidgetProvider` receiver.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `app/src/main/java/net/thunderbird/thunderbolt/AskWidgetProvider.kt`   | The whole file, plus its resources: `res/layout/widget_ask.xml`, `res/xml/widget_ask_info.xml`, `res/drawable/widget_ask_background.xml`, the `widget_ask_*` colors (`values`, `values-night`, `values-v31`, `values-night-v31`) and strings (`values` plus one `values-<locale>` folder per shipped locale). The home-screen widget opens `thunderbolt://widget/new-chat`, declared in `src-tauri/tauri.android.conf.json`; see [Home-screen widget](../architecture/tauri-shell.md#home-screen-widget-android).                                                                                                                                                                                                                             |

Android 15 enforces edge-to-edge for this app. The content view reserves the union of the
system bars, display cutout and keyboard, then forwards the remaining insets to the WebView.
This works even when CSS reports no bottom safe area and avoids applying the same inset again in
`useKeyboardInset`. Earlier Android versions keep the system's window adjustment.

Regenerable scaffold sits in the same files: the manifest's deep-link `intent-filter` carries
an `AUTO-GENERATED. DO NOT REMOVE.` marker and is rewritten. Hand-edits to generated content
do not survive a re-init.

`src-tauri/gen/apple` is committed too (Xcode project, `project.yml`, `Podfile`,
entitlements, `Info.plist`, app icons), but no Makefile target deletes it, so it has no
equivalent of the Android clobber.

### Android keyboard regression check

Use a debug APK built from the checked-in Android project. In portrait on Android 15 or later,
enable the on-screen keyboard, use the English UI and open an empty new chat with the keyboard
closed. Keep one existing chat visible in Recents with a unique title. Run once with gesture
navigation and once with three-button navigation.

```sh
# Set ANDROID_SERIAL when several devices are attached. Use the installed debug package ID.
pid=$(adb shell pidof net.thunderbird.thunderbolt.dev | tr -d '\r')
port=$(adb forward tcp:0 "localabstract:webview_devtools_remote_$pid")
CDP_URL="http://127.0.0.1:$port" bun e2e/native-smoke/android-keyboard.ts "Existing chat title"
adb forward --remove "tcp:$port"
```

The check uses Android input to open the keyboard and compares the WebView controls with the
keyboard bounds from WindowManager. It opens the slash menu, checks that the original height
returns after dismissing the keyboard, then opens Rename and cancels the edit.

### Common Android crashes

- **`ClassNotFoundException: net.thunderbird.thunderbolt.PlatformUtilsPlugin`**:
  `gen/android` was initialized for the wrong identifier, or re-initialized without carrying
  the hand-maintained sources over (a bare `rm -rf src-tauri/gen/android && bun tauri android init`
  drops `PlatformUtilsPlugin.kt`, and the app aborts about two seconds after launch with
  `PluginInitialization("platform-utils", …)`). `make dev-android` re-inits through
  `scripts/android-dev-init.sh` each run. After a direct `bun tauri:dev:android`, run
  `make dev-android-init` first. If the file is already missing,
  `git checkout -- src-tauri/gen/android/app/src/main/java/net/thunderbird/thunderbolt/PlatformUtilsPlugin.kt`
  restores it.
- **`No provider set` panic in dev**: fixed in `src-tauri/src/lib.rs` via
  `rustls::crypto::aws_lc_rs::default_provider().install_default()` before the devtools
  plugin loads. If it returns after a Tauri upgrade, upstream may have moved to a different
  crypto provider.

## Common Issues (All Platforms)

- **Backend not reachable from the device/emulator.** Tauri starts Vite on the Mac at
  `:1420` and the webview fetches from it. iOS simulator and Android emulator usually
  forward `localhost` correctly; a physical device needs `TAURI_DEV_HOST=0.0.0.0` and your
  Mac's LAN IP.
- **BYO-key provider routing.** All Tauri builds register `tauri-plugin-http`. With **Use Cloud Proxy** off (the default), own-key model and HTTP/SSE MCP requests use native HTTP and bypass webview CORS. With it on, `src/lib/proxy-fetch.ts` routes non-loopback targets through `/v1/proxy`, wrapping provider headers as `X-Proxy-Passthrough-*`. Loopback models, HTTP/SSE MCP servers and external agents always connect directly on desktop and mobile. Anthropic requests include its browser-origin opt-in header because the native plugin adds `Origin` too. Custom loopback models connect directly through `src/lib/fetch.ts`: browser fetch by default, or native HTTP on Tauri when Use Native Fetch is on.
- **Direct connections** need the final endpoint URL; see [native redirect policy](../architecture/universal-proxy.md#hosted-and-standalone). Native TLS trusts OS certificates as well as bundled public roots.
- **Cloud Proxy on while signed out** produces backend 401s for non-loopback targets until the user turns it off or signs in.

## Local desktop builds

`make build-desktop-local` runs `bun tauri build --bundles app dmg` and prints the path to
`src-tauri/target/release/bundle/macos/Thunderbolt.app`, so it is macOS-only. It skips the
updater bundle, which needs `TAURI_SIGNING_PRIVATE_KEY`; CI owns signed releases.

Two things differ from CI, both from `src-tauri/.cargo/config.toml`:

- `rustflags = ["-C", "target-cpu=native"]` on all four desktop targets, so the binary may
  use instructions the receiving machine lacks (illegal-instruction crash at launch). Fine
  where you built it, not for sharing. `.github/workflows/desktop-release.yml` neutralises
  it with `RUSTFLAGS: ''` on the release jobs and `RUSTFLAGS: '-C target-cpu=x86-64'` on the
  Intel build.
- `rustc-wrapper = "../scripts/rustc-wrapper.sh"`, which `exec`s `sccache` when it is on
  `PATH` and the plain compiler otherwise. sccache is therefore optional, and installing it is
  what makes rebuilds cheap. CI clears it with `RUSTC_WRAPPER: ''`.
