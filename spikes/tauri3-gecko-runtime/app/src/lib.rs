/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! The prototype's checks, each shown on the page (frontend/main.js): the page
//! loads from the app's own scheme, `ping` makes an invoke round trip,
//! `greeting` is an event from Rust, `download` and `upload` move raw bytes
//! larger than one channel message, the CSP holds, and the navigation guard
//! refuses a load. Below the app, an incognito child webview shows a page
//! from the web in the web helper, beside the app helper.

use tauri::{
  Emitter, Runtime,
  ipc::{InvokeBody, Request, Response},
  plugin::{Builder as PluginBuilder, TauriPlugin},
  webview::PageLoadEvent,
};
#[cfg(not(target_os = "android"))]
use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, webview::WebviewBuilder};

/// The page refuses to navigate here, to show the navigation handler works.
const REFUSED_HOST: &str = "example.com";
#[cfg(not(target_os = "android"))]
const WEB_PAGE: &str = "https://example.org/";
#[cfg(not(target_os = "android"))]
const WEB_HEIGHT: f64 = 200.0;

#[tauri::command]
fn ping(value: String) -> String {
  format!("pong: {value}")
}

/// `size` bytes of a pattern the page checks: byte i is i % 251.
#[tauri::command]
fn download(size: usize) -> Response {
  Response::new((0..size).map(|i| (i % 251) as u8).collect::<Vec<_>>())
}

/// The raw body's length, and whether byte i is i % 239 throughout.
#[tauri::command]
fn upload(request: Request<'_>) -> String {
  let InvokeBody::Raw(bytes) = request.body() else {
    return "not a raw body".into();
  };
  let intact = bytes
    .iter()
    .enumerate()
    .all(|(i, &byte)| byte == (i % 239) as u8);
  format!(
    "{} bytes, {}",
    bytes.len(),
    if intact { "intact" } else { "corrupted" }
  )
}

/// Refuses the main webview's loads of REFUSED_HOST.
fn navigation_guard<R: Runtime>() -> TauriPlugin<R> {
  PluginBuilder::new("navigation-guard")
    .on_navigation(|webview, url| {
      let refused = webview.label() == "main" && url.host_str() == Some(REFUSED_HOST);
      if refused {
        log::info!("navigation guard: refused {url}");
      }
      !refused
    })
    .build()
}

#[cfg(target_os = "android")]
fn android_main() {
  run();
}

// Android starts here instead of through `#[tauri::mobile_entry_point]`,
// which only knows Wry.
#[cfg(target_os = "android")]
tauri_runtime_gecko::android_binding!(android_main);

/// Runs the app; `main` on desktop, `android_main` on Android.
pub fn run() {
  // Tao sends stdout and stderr to logcat on Android.
  env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
  tauri::Builder::default()
        .runtime(tauri_runtime_gecko::Gecko::default())
        .plugin(navigation_guard())
        .invoke_handler(tauri::generate_handler![ping, download, upload])
        // As Thunderbolt's webview_recovery does: a page whose process died
        // reloads, which on Gecko starts a new helper if the helper died.
        .on_web_content_process_terminate(|webview, termination| {
            log::warn!(
                "{} terminated: {:?}; reloading",
                webview.label(),
                termination.reason
            );
            if let Err(error) = webview.reload() {
                log::warn!("couldn't reload {}: {error}", webview.label());
            }
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Finished {
                let _ = webview.emit("greeting", "hello from Rust");
            }
        })
        .setup(|app| {
            // Child webviews are desktop-only in Tauri.
            #[cfg(not(target_os = "android"))]
            {
            let window = app
                .get_window("main")
                .expect("the main window is configured");
            let size = window
                .inner_size()?
                .to_logical::<f64>(window.scale_factor()?);
            window.add_child(
                WebviewBuilder::new("web", WebviewUrl::External(WEB_PAGE.parse()?))
                    .incognito(true)
                    .position(LogicalPosition::new(0.0, size.height - WEB_HEIGHT))
                    .size(LogicalSize::new(size.width, WEB_HEIGHT)),
            )?;
            }
            #[cfg(target_os = "android")]
            let _ = app;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Gecko prototype");
}
