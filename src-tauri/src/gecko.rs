/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Spike (spikes/gecko-embed-macos): the in-app browser as a GeckoView for
//! macOS session instead of a child WKWebView.
//!
//! Gecko never runs in this process: the glue starts it in a helper process
//! (`gecko-helper`, next to the executable) the first time a page opens, so a
//! page that exploits Gecko lands there, away from Thunderbolt's tokens and
//! keys. Each session's content shows over the preview pane's DOM rect in the
//! main window, through a layer the helper draws into, and the glue sends the
//! helper the session's input.

use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, Runtime};

type EventFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);

extern "C" {
    fn gv_init(on_event: EventFn, profile_name: *const c_char);
    fn gv_open(ns_window: *mut c_void, url: *const c_char, opener: *mut c_void) -> *mut c_void;
    fn gv_set_frame(session: *mut c_void, x: f64, y: f64, width: f64, height: f64);
    fn gv_load(session: *mut c_void, url: *const c_char);
    fn gv_set_hidden(session: *mut c_void, hidden: c_int);
    fn gv_go_back(session: *mut c_void);
    fn gv_go_forward(session: *mut c_void);
    fn gv_reload(session: *mut c_void);
    fn gv_stop(session: *mut c_void);
    fn gv_close(session: *mut c_void);
    fn gv_set_menu_labels(open_in_new_tab: *const c_char, copy_link: *const c_char);
    fn gv_set_label(key: *const c_char, value: *const c_char);
    fn gv_quit();
}

/// A DOM rect in the main webview's page, in CSS pixels.
#[derive(serde::Deserialize, Clone, Copy)]
pub struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The text of the native link menu and page dialogs, translated by the
/// frontend. `dialog` is keyed as `gv_set_label` documents in
/// spikes/gecko-embed-macos/host-tauri/glue/geckoview_glue.h.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Labels {
    open_in_new_tab: String,
    copy_link: String,
    dialog: HashMap<String, String>,
}

/// Open sessions by id, each as the glue's handle address. The handles are
/// Objective-C objects, used only on the main thread.
#[derive(Default)]
pub struct Sessions {
    next_id: AtomicU64,
    handles: Mutex<HashMap<u64, usize>>,
}

static EVENTS: OnceLock<Box<dyn Fn(u64, &str, &str) + Send + Sync>> = OnceLock::new();

/// Gecko → frontend, as a `gecko` event with the session id. The glue only
/// knows its handles, so the id is looked up here.
extern "C" fn on_gecko_event(session: *mut c_void, kind: *const c_char, value: *const c_char) {
    if kind.is_null() || value.is_null() {
        return;
    }
    let kind = unsafe { CStr::from_ptr(kind) }.to_string_lossy();
    let value = unsafe { CStr::from_ptr(value) }.to_string_lossy();
    if let Some(emit) = EVENTS.get() {
        emit(session as u64, &kind, &value);
    }
}

/// Registers the commands' state and Gecko's event callback.
pub fn configure<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.manage(Sessions::default()).setup(|app| {
        let handle = app.handle().clone();
        let _ = EVENTS.set(Box::new(move |session, kind, value| {
            let sessions = handle.state::<Sessions>();
            let id = sessions
                .handles
                .lock()
                .unwrap()
                .iter()
                .find_map(|(id, address)| (*address as u64 == session).then_some(*id));
            let _ = handle.emit("gecko", json!({ "id": id, "type": kind, "value": value }));
        }));
        unsafe { gv_init(on_gecko_event, c"thunderbolt-gecko-spike-profile".as_ptr()) };
        Ok(())
    })
}

/// Runs `f` on the main thread with the session's handle. The lock is released
/// first: Gecko can call back into `on_gecko_event`, which takes it too.
fn with_session<R: Runtime>(
    app: &AppHandle<R>,
    id: u64,
    f: impl FnOnce(*mut c_void) + Send + 'static,
) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let address = handle
            .state::<Sessions>()
            .handles
            .lock()
            .unwrap()
            .get(&id)
            .copied();
        if let Some(address) = address {
            f(address as *mut c_void);
        }
    });
}

/// `url` as Gecko should load it, if it's a web address. Gecko itself refuses
/// file:, chrome: and about: pages for these loads (the helper loads them as
/// external links), but nothing else has any business reaching it.
fn web_url(url: &str) -> Result<CString, String> {
    let url = tauri::Url::parse(url).map_err(|error| error.to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("not a web address: {url}"));
    }
    CString::new(String::from(url)).map_err(|error| error.to_string())
}

/// Opens `url` in a new Gecko session over `frame` and returns its id.
/// `opener` is the session whose page asked for this one (a link opened in a
/// new tab): the load then gets that page's principal. Every other load gets
/// a null one, as a link from outside the browser would. The
/// first call starts Gecko; the view appears once Gecko is ready. `labels`
/// is the native menu and dialog text, in the app's current language.
#[tauri::command]
pub fn gecko_open<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    frame: Frame,
    labels: Labels,
    opener: Option<u64>,
) -> Result<u64, String> {
    let sessions = app.state::<Sessions>();
    let id = sessions.next_id.fetch_add(1, Ordering::Relaxed);
    let window = app.get_webview_window("main").ok_or("no main window")?;
    let ns_window = window.ns_window().map_err(|error| error.to_string())? as usize;
    let url = web_url(&url)?;
    let open_in_new_tab =
        CString::new(labels.open_in_new_tab).map_err(|error| error.to_string())?;
    let copy_link = CString::new(labels.copy_link).map_err(|error| error.to_string())?;
    let dialog = labels
        .dialog
        .into_iter()
        .map(|(key, value)| Ok((CString::new(key)?, CString::new(value)?)))
        .collect::<Result<Vec<_>, std::ffi::NulError>>()
        .map_err(|error| error.to_string())?;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        unsafe { gv_set_menu_labels(open_in_new_tab.as_ptr(), copy_link.as_ptr()) };
        for (key, value) in &dialog {
            unsafe { gv_set_label(key.as_ptr(), value.as_ptr()) };
        }
        let opener_address = opener.and_then(|opener| {
            handle
                .state::<Sessions>()
                .handles
                .lock()
                .unwrap()
                .get(&opener)
                .copied()
        });
        let session = unsafe {
            gv_open(
                ns_window as *mut c_void,
                url.as_ptr(),
                opener_address.unwrap_or(0) as *mut c_void,
            )
        };
        handle
            .state::<Sessions>()
            .handles
            .lock()
            .unwrap()
            .insert(id, session as usize);
        unsafe { gv_set_frame(session, frame.x, frame.y, frame.width, frame.height) };
    })
    .map_err(|error| error.to_string())?;
    Ok(id)
}

#[tauri::command]
pub fn gecko_set_frame<R: Runtime>(app: AppHandle<R>, id: u64, frame: Frame) {
    with_session(&app, id, move |session| unsafe {
        gv_set_frame(session, frame.x, frame.y, frame.width, frame.height)
    });
}

/// Loads `url` in an open session, keeping its history.
#[tauri::command]
pub fn gecko_load<R: Runtime>(app: AppHandle<R>, id: u64, url: String) -> Result<(), String> {
    let url = web_url(&url)?;
    with_session(&app, id, move |session| unsafe {
        gv_load(session, url.as_ptr())
    });
    Ok(())
}

/// A browser toolbar's history and loading commands.
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Navigation {
    Back,
    Forward,
    Reload,
    Stop,
}

#[tauri::command]
pub fn gecko_navigate<R: Runtime>(app: AppHandle<R>, id: u64, action: Navigation) {
    with_session(&app, id, move |session| unsafe {
        match action {
            Navigation::Back => gv_go_back(session),
            Navigation::Forward => gv_go_forward(session),
            Navigation::Reload => gv_reload(session),
            Navigation::Stop => gv_stop(session),
        }
    });
}

#[tauri::command]
pub fn gecko_set_hidden<R: Runtime>(app: AppHandle<R>, id: u64, hidden: bool) {
    with_session(&app, id, move |session| unsafe {
        gv_set_hidden(session, hidden.into())
    });
}

#[tauri::command]
pub fn gecko_close<R: Runtime>(app: AppHandle<R>, id: u64) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let address = handle
            .state::<Sessions>()
            .handles
            .lock()
            .unwrap()
            .remove(&id);
        if let Some(address) = address {
            unsafe { gv_close(address as *mut c_void) };
        }
    });
}

/// For `RunEvent::ExitRequested`: tells Gecko's helper process to quit. The
/// app exits as usual; the helper also quits once the app is gone.
pub fn quit() {
    unsafe { gv_quit() }
}
