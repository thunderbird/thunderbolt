// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

//! Stage 4: a Tauri app hosting GeckoView for macOS in-process.
//!
//! Gecko boots first (so `NSApp` is Gecko's `GeckoNSApplication`) and, where it
//! would spin `[NSApp run]`, calls back into [`run_tauri`]. Tauri's event loop
//! then spins the same main run loop, which also services Gecko. The panel's
//! Gecko view is a native `NSView` kept over a DOM element, the same way
//! Thunderbolt's in-app browser positions its child webview today.

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::{Mutex, OnceLock};

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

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

static APP: OnceLock<AppHandle> = OnceLock::new();

/// The open Gecko session, as an address: Objective-C objects are main-thread
/// only, and every use below happens on the main thread.
#[derive(Default)]
struct Browser(Mutex<Option<usize>>);

#[derive(serde::Deserialize, Clone, Copy)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn on_main<F: FnOnce(&AppHandle) + Send + 'static>(f: F) {
    let app = APP.get().expect("app not running").clone();
    let handle = app.clone();
    app.run_on_main_thread(move || f(&handle)).expect("main thread");
}

#[tauri::command]
fn open_browser(url: String, frame: Frame) {
    on_main(move |app| {
        let browser = app.state::<Browser>();
        let mut session = browser.0.lock().unwrap();
        if session.is_some() {
            return;
        }
        let window = app.get_webview_window("main").expect("main window");
        let ns_window = window.ns_window().expect("ns_window");
        let url = CString::new(url).unwrap();
        let handle = unsafe { gv_open(ns_window, url.as_ptr()) };
        unsafe { gv_set_frame(handle, frame.x, frame.y, frame.width, frame.height) };
        *session = Some(handle as usize);
    });
}

#[tauri::command]
fn set_browser_frame(frame: Frame) {
    on_main(move |app| {
        if let Some(handle) = *app.state::<Browser>().0.lock().unwrap() {
            unsafe { gv_set_frame(handle as *mut c_void, frame.x, frame.y, frame.width, frame.height) };
        }
    });
}

#[tauri::command]
fn load_url(url: String) {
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
    if let Some(app) = APP.get() {
        let _ = app.emit("gecko", json!({ "type": kind, "value": value }));
    }
}

/// Runs in place of Gecko's `[NSApp run]` (see `GeckoViewMacMain`).
extern "C" fn run_tauri(_context: *mut c_void) {
    unsafe { gv_replay_did_finish_launching() };
    let app = tauri::Builder::default()
        .manage(Browser::default())
        .invoke_handler(tauri::generate_handler![open_browser, set_browser_frame, load_url])
        .setup(|app| {
            APP.set(app.handle().clone()).ok();
            Ok(())
        })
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

fn main() {
    let args: Vec<CString> = std::env::args().map(|a| CString::new(a).unwrap()).collect();
    let mut argv: Vec<*mut c_char> = args.iter().map(|a| a.as_ptr() as *mut c_char).collect();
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
