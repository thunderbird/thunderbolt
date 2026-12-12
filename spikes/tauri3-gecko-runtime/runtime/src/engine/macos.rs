/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! macOS: GeckoView for macOS sessions in one of two `gecko-helper`
//! processes, through the glue (`glue/geckoview_glue.h`). The app helper
//! serves the app's hosts; the web helper is a private profile for pages from
//! the web. The glue calls back on the main thread, which is the event loop's.

use std::{
  borrow::Cow,
  ffi::{CStr, CString, c_char, c_int, c_void},
};

use http::Response;

use super::Frame;

mod ffi {
  use std::ffi::{c_char, c_int, c_void};

  pub type EventFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);
  pub type HostRequestFn = extern "C" fn(
    *mut c_void,
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
    *const u8,
    usize,
  );
  pub type MessageFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);
  pub type NavigationFn = extern "C" fn(*mut c_void, *const c_char) -> c_int;

  unsafe extern "C" {
    pub fn gv_init(on_event: EventFn, profile_name: *const c_char);
    pub fn gv_init_app(
      on_event: EventFn,
      on_host_request: HostRequestFn,
      on_message: MessageFn,
      on_navigation: NavigationFn,
      profile_path: *const c_char,
      hosts: *const c_char,
    );
    pub fn gv_open(ns_window: *mut c_void, url: *const c_char, opener: *mut c_void) -> *mut c_void;
    pub fn gv_open_app(
      ns_window: *mut c_void,
      url: *const c_char,
      scripts: *const c_char,
    ) -> *mut c_void;
    pub fn gv_set_scripts(session: *mut c_void, scripts: *const c_char);
    pub fn gv_eval(session: *mut c_void, script: *const c_char);
    pub fn gv_host_reply(
      request_id: *const c_char,
      status: c_int,
      headers_json: *const c_char,
      body: *const u8,
      body_length: usize,
    );
    pub fn gv_set_frame(session: *mut c_void, x: f64, y: f64, width: f64, height: f64);
    pub fn gv_start_window_drag(ns_window: *mut c_void) -> c_int;
    pub fn gv_load(session: *mut c_void, url: *const c_char);
    pub fn gv_set_hidden(session: *mut c_void, hidden: c_int);
    pub fn gv_go_back(session: *mut c_void);
    pub fn gv_go_forward(session: *mut c_void);
    pub fn gv_reload(session: *mut c_void);
    pub fn gv_stop(session: *mut c_void);
    pub fn gv_close(session: *mut c_void);
    pub fn gv_set_menu_labels(open_in_new_tab: *const c_char, copy_link: *const c_char);
    pub fn gv_set_label(key: *const c_char, value: *const c_char);

    // libdispatch, for answering a host request from any thread.
    pub static _dispatch_main_q: c_void;
    pub fn dispatch_async_f(
      queue: *const c_void,
      context: *mut c_void,
      work: extern "C" fn(*mut c_void),
    );
  }
}

fn c_str(value: *const c_char) -> String {
  if value.is_null() {
    return String::new();
  }
  unsafe { CStr::from_ptr(value) }
    .to_string_lossy()
    .into_owned()
}

/// A C string from `value`, dropping interior NULs (which no URL, script or
/// JSON the runtime sends should hold).
fn c_string(value: impl Into<Vec<u8>>) -> CString {
  let mut bytes = value.into();
  bytes.retain(|&byte| byte != 0);
  CString::new(bytes).expect("NULs were removed")
}

fn session(handle: usize) -> *mut c_void {
  handle as *mut c_void
}

/// Start dragging `ns_window` from the left mouse-down one of its Gecko views
/// got, if the button is still held. False when there is no such press.
pub(crate) fn start_window_drag(ns_window: *mut c_void) -> bool {
  // SAFETY: `ns_window` is a live NSWindow, and window closures run on the
  // main thread.
  unsafe { ffi::gv_start_window_drag(ns_window) != 0 }
}

/// Set up both helpers; neither starts before its first session.
pub(super) fn init(identifier: &str, hosts: &[String]) {
  let profile = std::env::var_os("HOME")
    .map(std::path::PathBuf::from)
    .unwrap_or_default()
    .join("Library/Application Support")
    .join(identifier)
    .join("Gecko");
  let hosts = hosts.join(",");
  log::info!("gecko: app profile {}, hosts {hosts}", profile.display());
  let profile = c_string(profile.to_string_lossy().as_bytes());
  let hosts = c_string(hosts);
  // The web helper's profile is a throwaway folder in the temporary directory.
  let web_profile = c_string(format!("{identifier}-web"));
  unsafe {
    ffi::gv_init(on_event, web_profile.as_ptr());
    ffi::gv_init_app(
      on_event,
      on_host_request,
      on_message,
      on_navigation,
      profile.as_ptr(),
      hosts.as_ptr(),
    );
  }
}

/// # Safety
///
/// `ns_window` must be a live `NSWindow*`; main thread only.
pub(super) unsafe fn open(ns_window: *mut c_void, url: &str, web: bool, scripts_json: &str) -> usize {
  let url = c_string(url);
  let handle = if web {
    unsafe { ffi::gv_open(ns_window, url.as_ptr(), std::ptr::null_mut()) }
  } else {
    let scripts = c_string(scripts_json);
    unsafe { ffi::gv_open_app(ns_window, url.as_ptr(), scripts.as_ptr()) }
  };
  handle as usize
}

extern "C" fn on_event(handle: *mut c_void, kind: *const c_char, value: *const c_char) {
  super::handle_event(handle as usize, &c_str(kind), &c_str(value));
}

extern "C" fn on_navigation(handle: *mut c_void, url: *const c_char) -> c_int {
  i32::from(super::handle_navigation(handle as usize, &c_str(url)))
}

extern "C" fn on_message(handle: *mut c_void, body: *const c_char, url: *const c_char) {
  super::handle_message(handle as usize, c_str(body), &c_str(url));
}

extern "C" fn on_host_request(
  handle: *mut c_void,
  request_id: *const c_char,
  url: *const c_char,
  method: *const c_char,
  headers_json: *const c_char,
  body: *const u8,
  body_length: usize,
) {
  let body = if body.is_null() || body_length == 0 {
    Vec::new()
  } else {
    // SAFETY: the glue passes body_length bytes at body, valid for this call.
    unsafe { std::slice::from_raw_parts(body, body_length) }.to_vec()
  };
  let request_id = c_str(request_id);
  let Ok(headers) = serde_json::from_str::<Vec<(String, String)>>(&c_str(headers_json)) else {
    log::warn!("gecko: malformed headers for {}", c_str(url));
    reply(&request_id, None);
    return;
  };
  super::handle_host_request(
    handle as usize,
    request_id,
    &c_str(url),
    &c_str(method),
    headers,
    body,
  );
}

/// Answer a host request; `None` fails it. Main thread only.
pub(super) fn reply(request_id: &str, response: Option<Response<Cow<'static, [u8]>>>) {
  let request_id = c_string(request_id);
  let Some(response) = response else {
    unsafe { ffi::gv_host_reply(request_id.as_ptr(), 0, c"[]".as_ptr(), std::ptr::null(), 0) };
    return;
  };
  let headers = super::response_headers(&response);
  let headers = c_string(serde_json::to_string(&headers).expect("headers serialize"));
  let body = response.body();
  unsafe {
    ffi::gv_host_reply(
      request_id.as_ptr(),
      i32::from(response.status().as_u16()),
      headers.as_ptr(),
      body.as_ptr(),
      body.len(),
    );
  }
}

/// Run `work` on the main thread, later.
pub(super) fn on_main_thread(work: impl FnOnce() + Send + 'static) {
  extern "C" fn run(context: *mut c_void) {
    let work = unsafe { Box::from_raw(context.cast::<Box<dyn FnOnce()>>()) };
    work();
  }
  let work: Box<Box<dyn FnOnce()>> = Box::new(Box::new(work));
  unsafe {
    ffi::dispatch_async_f(
      std::ptr::addr_of!(ffi::_dispatch_main_q),
      Box::into_raw(work).cast(),
      run,
    );
  }
}

pub(super) fn set_labels(open_in_new_tab: &str, copy_link: &str, dialog: &[(String, String)]) {
  let open_in_new_tab = c_string(open_in_new_tab);
  let copy_link = c_string(copy_link);
  unsafe { ffi::gv_set_menu_labels(open_in_new_tab.as_ptr(), copy_link.as_ptr()) };
  for (key, value) in dialog {
    let key = c_string(key.as_str());
    let value = c_string(value.as_str());
    unsafe { ffi::gv_set_label(key.as_ptr(), value.as_ptr()) };
  }
}

pub(super) fn set_scripts(handle: usize, scripts_json: &str) {
  let scripts = c_string(scripts_json);
  unsafe { ffi::gv_set_scripts(session(handle), scripts.as_ptr()) };
}

pub(super) fn eval(handle: usize, script: &str) {
  let script = c_string(script);
  unsafe { ffi::gv_eval(session(handle), script.as_ptr()) };
}

pub(super) fn set_frame(handle: usize, frame: Frame) {
  unsafe { ffi::gv_set_frame(session(handle), frame.x, frame.y, frame.width, frame.height) };
}

pub(super) fn load(handle: usize, url: &str) {
  let url = c_string(url);
  unsafe { ffi::gv_load(session(handle), url.as_ptr()) };
}

pub(super) fn set_hidden(handle: usize, hidden: bool) {
  unsafe { ffi::gv_set_hidden(session(handle), c_int::from(hidden)) };
}

pub(super) fn go_back(handle: usize) {
  unsafe { ffi::gv_go_back(session(handle)) };
}

pub(super) fn go_forward(handle: usize) {
  unsafe { ffi::gv_go_forward(session(handle)) };
}

pub(super) fn reload(handle: usize) {
  unsafe { ffi::gv_reload(session(handle)) };
}

pub(super) fn stop(handle: usize) {
  unsafe { ffi::gv_stop(session(handle)) };
}

pub(super) fn close(handle: usize) {
  unsafe { ffi::gv_close(session(handle)) };
}
