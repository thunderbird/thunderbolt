/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#[cfg(target_os = "android")]
mod android_tls;
// These modules are used by Tauri's command system through macros
// The compiler can't see the usage, so we allow dead_code warnings
#[cfg(test)]
mod app_commands;
mod app_origin;
pub mod cli_installer;
#[allow(dead_code)]
pub mod commands;
mod engine_support;
#[cfg(test)]
mod frame_origin_acl;
mod navigation_guard;
pub mod oauth_server;
pub mod platform_utils;
#[cfg(desktop)]
mod preview;
#[cfg(desktop)]
mod tray;
mod webview_permissions;
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    all(target_os = "android", feature = "gecko"),
    test
))]
mod webview_recovery;

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "ios"))]
use tauri::Manager;

// Shared app builder function
pub fn create_app() -> tauri::Builder<tauri::DynRuntime> {
    let builder = tauri::Builder::default();
    #[cfg(all(any(target_os = "macos", target_os = "android"), feature = "gecko"))]
    let builder = builder.runtime(tauri_runtime_gecko::Gecko::default());
    #[cfg(not(all(any(target_os = "macos", target_os = "android"), feature = "gecko")))]
    let builder = builder.runtime(tauri_runtime_wry::Wry::default());
    let mut builder = webview_permissions::configure(builder);

    // Gecko on Android closes its session when the content process dies and reopens it only
    // on reload, so it needs the same recovery as WebKit.
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        all(target_os = "android", feature = "gecko")
    ))]
    {
        builder = webview_recovery::native::configure(builder);
    }

    // Single-instance: focus existing window when a second instance is launched (desktop only)
    #[cfg(desktop)]
    {
        builder = builder.manage(tray::TrayState::default());
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Err(error) = commands::show_main_window(app.clone()) {
                eprintln!("Could not restore the main window: {error}");
            }
        }));
    }

    // Core plugins that are always enabled
    builder = builder
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_haptics::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_passkey::init())
        .plugin(platform_utils::init())
        .invoke_handler(tauri::generate_handler![
            commands::show_main_window,
            commands::hide_main_window,
            #[cfg(desktop)]
            tray::initialize_tray,
            commands::set_interface_style,
            commands::start_oauth_server,
            commands::stop_oauth_server,
            commands::install_thunderbolt_cli,
            #[cfg(any(
                target_os = "macos",
                target_os = "ios",
                all(target_os = "android", feature = "gecko")
            ))]
            webview_recovery::native::retry_webview_after_crash,
            #[cfg(desktop)]
            preview::preview_open,
            #[cfg(desktop)]
            preview::preview_set_frame,
            #[cfg(desktop)]
            preview::preview_load,
            #[cfg(desktop)]
            preview::preview_set_hidden,
            #[cfg(desktop)]
            preview::preview_navigate,
            #[cfg(desktop)]
            preview::preview_close,
        ]);

    #[cfg(debug_assertions)]
    {
        // tauri-plugin-devtools pulls in reqwest 0.13 (rustls). On iOS dev builds the rustls
        // stack panics on first HTTPS call without an explicit crypto provider — release builds
        // exclude this plugin entirely so they're unaffected.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        builder = builder.plugin(tauri_plugin_devtools::init());
    }

    // Keeps previews on web pages and main on the app (see navigation_guard).
    builder = builder.plugin(navigation_guard::init());

    // macOS window vibrancy is configured declaratively in tauri.macos.conf.json
    // (`windowEffects: hudWindow` + `transparent` + `macOSPrivateApi` +
    // `titleBarStyle: Overlay` for the overlaid traffic lights), a platform
    // config Tauri auto-merges over the opaque base window in tauri.conf.json.
    // These are scoped to macOS on purpose: a transparent WebView2 window would
    // break compositing on Windows (dead scrollbars). The frontend keeps the
    // main content pane opaque and paints the left sidebar translucent so only
    // it reads as glass (see `.mac-vibrancy` in src/index.css).
    // `followsWindowActiveState` flattens the blur while the window is inactive,
    // matching native macOS apps.

    // Frameless main window on Windows/Linux: hide the native title bar and let
    // the frontend paint its own min/maximize/close controls at the top-right
    // (`WindowControls`), matching the platform convention while keeping the
    // opaque, edge-to-edge canvas. macOS uses `titleBarStyle: Overlay` from
    // tauri.macos.conf.json instead — setting `decorations: false` there would
    // strip the native traffic lights, so the borderless flag is scoped to the
    // custom-controls platforms.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        builder = builder.setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_decorations(false);
            }
            Ok(())
        });
    }

    // WebKitGTK's WASM optimizing JIT tier (OMG) leaks native memory when repeatedly
    // recompiling wa-sqlite's WASM module (used via IDBBatchAtomicVFS, PowerSync's OPFS
    // fallback on this platform - see getPowerSyncOptions in src/db/powersync/database.ts),
    // eventually OOM-killing the WebKitWebProcess. Disabling just the OMG tier (baseline
    // JIT stays on) avoids it. Must be set before the webview is created, since WebKitGTK
    // reads JSC_* env vars at its own init time. Remove once upstream WebKit fixes this
    // (tracked at https://bugs.webkit.org/show_bug.cgi?id=319572).
    #[cfg(target_os = "linux")]
    {
        std::env::set_var("JSC_useOMGJIT", "false");
    }

    // `transparent: true` now lives only in tauri.macos.conf.json, so the iOS
    // WKWebView is opaque by default. This belt-and-suspenders call keeps it
    // opaque regardless: a non-opaque webview would let the root view
    // controller's systemBackgroundColor — white in light mode, black in dark —
    // bleed through the status-bar and home-indicator safe areas, so the status
    // bar reads as white on the light theme. Forcing opaque makes those regions
    // paint the web canvas (the themed --color-background) instead.
    // Native HTTPS (tauri-plugin-http) verifies certificates through Android.
    #[cfg(target_os = "android")]
    {
        builder = builder.setup(|app| {
            android_tls::init(app);
            Ok(())
        });
    }

    #[cfg(target_os = "ios")]
    {
        builder = builder.setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    use objc2_ui_kit::UIView;
                    let Some(webview) = webview.downcast_ref::<tauri_runtime_wry::Webview>() else {
                        return;
                    };
                    // SAFETY: on iOS `inner()` returns the WKWebView, a UIView subclass.
                    unsafe {
                        let view = &*(webview.inner() as *const UIView);
                        view.setOpaque(true);
                    }
                });
            }
            Ok(())
        });
    }

    builder
}

// Android/iOS entry point for Tauri mobile builds. mobile_entry_point only knows
// Wry, so the Gecko runtime brings its own Android binding.
#[cfg_attr(
    all(mobile, not(all(target_os = "android", feature = "gecko"))),
    tauri::mobile_entry_point
)]
pub fn run() {
    std::env::set_var("RUST_BACKTRACE", "1");

    create_app()
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                if let Err(error) = commands::show_main_window(_app.clone()) {
                    eprintln!("Could not restore the main window: {error}");
                }
            }
        });
}

#[cfg(all(target_os = "android", feature = "gecko"))]
tauri_runtime_gecko::android_binding!(run);
