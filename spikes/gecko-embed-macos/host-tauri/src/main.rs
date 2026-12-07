// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

//! Stage 4: a Tauri app hosting GeckoView for macOS in-process.
//!
//! Gecko boots first (so `NSApp` is Gecko's `GeckoNSApplication`) and, where it
//! would spin `[NSApp run]`, calls back into `run_tauri`. Tauri's event loop
//! then spins the same main run loop, which also services Gecko. The panel's
//! Gecko view is a native `NSView` kept over a DOM element, the same way
//! Thunderbolt's in-app browser positions its child webview today.
//!
//! Built without the default `gecko` feature, the panel is instead a Tauri
//! child webview (WKWebView), which is what Thunderbolt ships today: the
//! baseline for `tools/measure.py`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Wry};

static APP: OnceLock<AppHandle> = OnceLock::new();
static PAGE_LOADED: AtomicBool = AtomicBool::new(false);

#[derive(serde::Deserialize, Clone, Copy)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Prints a startup mark for `tools/measure.py`: wall-clock ms, so it lines up
/// with the launcher's own clock.
fn mark(name: &str) {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    eprintln!("[timing] {name} {ms}");
}

/// Marks the first finished top-level page load.
fn mark_page_loaded() {
    if !PAGE_LOADED.swap(true, Ordering::Relaxed) {
        mark("page_loaded");
    }
}

/// `GV_START_URL` overrides the page the UI opens first (measurements use a
/// local page so the network doesn't skew them).
fn start_url(requested: String) -> String {
    std::env::var("GV_START_URL").unwrap_or(requested)
}

fn on_main<F: FnOnce(&AppHandle) + Send + 'static>(f: F) {
    let app = APP.get().expect("app not running").clone();
    let handle = app.clone();
    app.run_on_main_thread(move || f(&handle)).expect("main thread");
}

fn builder() -> tauri::Builder<Wry> {
    tauri::Builder::default()
        .manage(engine::Browser::default())
        .invoke_handler(tauri::generate_handler![
            engine::open_browser,
            engine::set_browser_frame,
            engine::load_url
        ])
        .setup(|app| {
            mark("tauri_ready");
            APP.set(app.handle().clone()).ok();
            Ok(())
        })
}

fn main() {
    mark("main");
    engine::main();
}

#[cfg(feature = "gecko")]
mod engine {
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::sync::Mutex;

    use serde_json::json;
    use tauri::{Emitter, Manager};

    use super::{builder, mark, mark_page_loaded, on_main, start_url, Frame, APP};

    type RunLoopFn = extern "C" fn(*mut c_void);
    type EventFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);

    extern "C" {
        fn gv_main(
            argc: c_int,
            argv: *mut *mut c_char,
            run_loop: RunLoopFn,
            context: *mut c_void,
            on_event: EventFn,
        ) -> c_int;
        fn gv_open(ns_window: *mut c_void, url: *const c_char) -> *mut c_void;
        fn gv_set_frame(session: *mut c_void, x: f64, y: f64, width: f64, height: f64);
        fn gv_load(session: *mut c_void, url: *const c_char);
        fn gv_replay_did_finish_launching();
        fn gv_request_quit();
    }

    /// The open Gecko session, as an address: Objective-C objects are
    /// main-thread only, and every use below happens on the main thread.
    #[derive(Default)]
    pub struct Browser(Mutex<Option<usize>>);

    #[tauri::command]
    pub fn open_browser(url: String, frame: Frame) {
        on_main(move |app| {
            let browser = app.state::<Browser>();
            let mut session = browser.0.lock().unwrap();
            if session.is_some() {
                return;
            }
            mark("browser_open");
            let window = app.get_webview_window("main").expect("main window");
            let ns_window = window.ns_window().expect("ns_window");
            let url = CString::new(start_url(url)).unwrap();
            let handle = unsafe { gv_open(ns_window, url.as_ptr()) };
            unsafe { gv_set_frame(handle, frame.x, frame.y, frame.width, frame.height) };
            *session = Some(handle as usize);
        });
    }

    #[tauri::command]
    pub fn set_browser_frame(frame: Frame) {
        on_main(move |app| {
            if let Some(handle) = *app.state::<Browser>().0.lock().unwrap() {
                unsafe {
                    gv_set_frame(handle as *mut c_void, frame.x, frame.y, frame.width, frame.height)
                };
            }
        });
    }

    #[tauri::command]
    pub fn load_url(url: String) {
        on_main(move |app| {
            if let Some(handle) = *app.state::<Browser>().0.lock().unwrap() {
                let url = CString::new(url).unwrap();
                unsafe { gv_load(handle as *mut c_void, url.as_ptr()) };
            }
        });
    }

    /// Gecko → frontend: location, title, security state and crashes.
    extern "C" fn on_gecko_event(_session: *mut c_void, kind: *const c_char, value: *const c_char) {
        let kind = unsafe { CStr::from_ptr(kind) }.to_string_lossy().into_owned();
        let value = unsafe { CStr::from_ptr(value) }.to_string_lossy().into_owned();
        if kind == "pagestop" {
            mark_page_loaded();
        }
        if let Some(app) = APP.get() {
            let _ = app.emit("gecko", json!({ "type": kind, "value": value }));
        }
    }

    /// Runs in place of Gecko's `[NSApp run]` (see `GeckoViewMacMain`).
    extern "C" fn run_tauri(_context: *mut c_void) {
        mark("gecko_ready");
        unsafe { gv_replay_did_finish_launching() };
        let app = builder()
            .build(tauri::generate_context!())
            .expect("error while building tauri application");
        // `run` would `process::exit` when its loop ends, skipping Gecko's
        // shutdown. `run_return` returns into nsAppShell::Run instead, and Gecko
        // decides when the loop ends: an exit Tauri wants becomes a Gecko quit,
        // which stops NSApp once Gecko has closed down.
        app.run_return(|_, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                api.prevent_exit();
                unsafe { gv_request_quit() };
            }
        });
    }

    pub fn main() {
        let args: Vec<CString> = std::env::args().map(|a| CString::new(a).unwrap()).collect();
        let mut argv: Vec<*mut c_char> =
            args.iter().map(|a| a.as_ptr() as *mut c_char).collect();
        argv.push(std::ptr::null_mut());
        let code = unsafe {
            gv_main(
                args.len() as c_int,
                argv.as_mut_ptr(),
                run_tauri,
                std::ptr::null_mut(),
                on_gecko_event,
            )
        };
        eprintln!("[host] Gecko shut down cleanly; exit code {code}");
        std::process::exit(code);
    }
}

/// Baseline: the panel is a Tauri child webview, as in Thunderbolt today.
#[cfg(not(feature = "gecko"))]
mod engine {
    use std::sync::Mutex;

    use tauri::webview::{PageLoadEvent, WebviewBuilder};
    use tauri::{LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl};

    use super::{builder, mark, mark_page_loaded, on_main, start_url, Frame};

    #[derive(Default)]
    pub struct Browser(Mutex<Option<Webview>>);

    #[tauri::command]
    pub fn open_browser(url: String, frame: Frame) {
        on_main(move |app| {
            let browser = app.state::<Browser>();
            let mut webview = browser.0.lock().unwrap();
            if webview.is_some() {
                return;
            }
            mark("browser_open");
            let window = app.get_window("main").expect("main window");
            let url = start_url(url).parse().expect("url");
            let child = WebviewBuilder::new("browser", WebviewUrl::External(url)).on_page_load(
                |_, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        mark_page_loaded();
                    }
                },
            );
            let child = window
                .add_child(
                    child,
                    LogicalPosition::new(frame.x, frame.y),
                    LogicalSize::new(frame.width, frame.height),
                )
                .expect("child webview");
            *webview = Some(child);
        });
    }

    #[tauri::command]
    pub fn set_browser_frame(frame: Frame) {
        on_main(move |app| {
            if let Some(webview) = app.state::<Browser>().0.lock().unwrap().as_ref() {
                let _ = webview.set_position(LogicalPosition::new(frame.x, frame.y));
                let _ = webview.set_size(LogicalSize::new(frame.width, frame.height));
            }
        });
    }

    #[tauri::command]
    pub fn load_url(url: String) {
        on_main(move |app| {
            if let Some(webview) = app.state::<Browser>().0.lock().unwrap().as_ref() {
                if let Ok(url) = url.parse() {
                    let _ = webview.navigate(url);
                }
            }
        });
    }

    pub fn main() {
        builder()
            .run(tauri::generate_context!())
            .expect("error while running tauri application");
    }
}
