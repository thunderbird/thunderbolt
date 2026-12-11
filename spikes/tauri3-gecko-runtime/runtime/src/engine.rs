/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! The boundary between the runtime and Gecko.
//!
//! Everything the runtime asks of a page goes through [`Session`]; everything a
//! page tells the runtime comes back through [`EngineHost`]. Both sides run on
//! the main thread. A session is a GeckoView session in the app mode helper
//! (`glue/geckoview_glue.h`): Gecko runs in `gecko-helper`, which serves the
//! app's `<scheme>.localhost` hosts from the runtime instead of the network.

use std::{
  borrow::Cow,
  cell::RefCell,
  collections::HashMap,
  ffi::{CStr, CString, c_char, c_void},
  rc::Rc,
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use http::{Request, Response};
use tauri_runtime::webview::PageLoadEvent;
use url::Url;

/// Sends the response to a scheme request; callable from any thread.
pub type Responder = Box<dyn FnOnce(Response<Cow<'static, [u8]>>) + Send>;

/// What a session reports back. Implemented by the runtime per webview.
pub trait EngineHost {
  /// A top-level load started or finished.
  fn page_load(&self, url: Url, event: PageLoadEvent);
  /// The page's `<title>` changed.
  fn title_changed(&self, title: String);
  /// The page is about to navigate to `url`; returning false cancels it.
  fn navigation_requested(&self, url: &Url) -> bool;
  /// The page called `window.ipc.postMessage(body)`; `page_url` is the
  /// sending document's URL, which Tauri checks against its capabilities.
  fn ipc_message(&self, page_url: &str, body: String);
  /// The page requested `http(s)://<scheme>.localhost/...`. `scheme` is the
  /// host's first label; `request` carries the full URL, method, headers and
  /// body. Gecko waits for `responder` to be called.
  fn scheme_request(&self, scheme: &str, request: Request<Vec<u8>>, responder: Responder);
}

/// A script to run in every new document, before the page's own scripts.
#[derive(Debug, Clone)]
pub struct InitScript {
  pub source: String,
  pub main_frame_only: bool,
}

/// What a session opens with.
pub struct OpenOptions {
  pub label: String,
  pub url: String,
  /// Logical points, relative to the window's content view. `None` fills it.
  pub frame: Option<Frame>,
  pub visible: bool,
  pub init_scripts: Vec<InitScript>,
  /// The schemes served as `<scheme>.localhost`; requests to any other
  /// `.localhost` host are refused.
  pub schemes: Vec<String>,
}

/// A rectangle in logical points, origin at the top left.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
}

mod ffi {
  use std::ffi::{c_char, c_int, c_void};

  pub type EventFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);
  pub type HostRequestFn = extern "C" fn(
    *mut c_void,
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
  );
  pub type MessageFn = extern "C" fn(*mut c_void, *const c_char, *const c_char);

  unsafe extern "C" {
    pub fn gv_init_app(
      on_event: EventFn,
      on_host_request: HostRequestFn,
      on_message: MessageFn,
      profile_path: *const c_char,
      hosts: *const c_char,
    );
    pub fn gv_open_app(ns_window: *mut c_void, url: *const c_char, scripts: *const c_char)
    -> *mut c_void;
    pub fn gv_set_scripts(session: *mut c_void, scripts: *const c_char);
    pub fn gv_eval(session: *mut c_void, script: *const c_char);
    pub fn gv_host_reply(
      request_id: *const c_char,
      status: c_int,
      headers_json: *const c_char,
      body_base64: *const c_char,
    );
    pub fn gv_set_frame(session: *mut c_void, x: f64, y: f64, width: f64, height: f64);
    pub fn gv_load(session: *mut c_void, url: *const c_char);
    pub fn gv_set_hidden(session: *mut c_void, hidden: c_int);
    pub fn gv_go_back(session: *mut c_void);
    pub fn gv_go_forward(session: *mut c_void);
    pub fn gv_reload(session: *mut c_void);
    pub fn gv_close(session: *mut c_void);

    // libdispatch, for answering a host request from any thread.
    pub static _dispatch_main_q: c_void;
    pub fn dispatch_async_f(
      queue: *const c_void,
      context: *mut c_void,
      work: extern "C" fn(*mut c_void),
    );
  }
}

/// A live session's host side, by glue handle.
struct Live {
  host: Rc<dyn EngineHost>,
  /// The last top-level location, for page load events.
  location: Option<Url>,
}

thread_local! {
  static SESSIONS: RefCell<HashMap<usize, Live>> = RefCell::new(HashMap::new());
  static APP_ORIGINS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// The host of the session behind `handle`, if it is still open.
fn host_of(handle: *mut c_void) -> Option<Rc<dyn EngineHost>> {
  SESSIONS.with(|sessions| sessions.borrow().get(&(handle as usize)).map(|live| live.host.clone()))
}

fn c_str(value: *const c_char) -> String {
  if value.is_null() {
    return String::new();
  }
  unsafe { CStr::from_ptr(value) }.to_string_lossy().into_owned()
}

/// A C string from `value`, dropping interior NULs (which no URL, script or
/// JSON the runtime sends should hold).
fn c_string(value: impl Into<Vec<u8>>) -> CString {
  let mut bytes = value.into();
  bytes.retain(|&byte| byte != 0);
  CString::new(bytes).expect("NULs were removed")
}

/// Start Gecko's app mode for the app `identifier`, serving `schemes` as
/// `<scheme>.localhost`. Call once, on the main thread, before any session.
pub fn init(identifier: &str, schemes: &[String]) {
  let profile = std::env::var_os("HOME")
    .map(std::path::PathBuf::from)
    .unwrap_or_default()
    .join("Library/Application Support")
    .join(identifier)
    .join("Gecko");
  let hosts = schemes
    .iter()
    .map(|scheme| format!("{scheme}.localhost"))
    .collect::<Vec<_>>()
    .join(",");
  APP_ORIGINS.with(|origins| {
    *origins.borrow_mut() = schemes
      .iter()
      .flat_map(|scheme| [format!("https://{scheme}.localhost"), format!("http://{scheme}.localhost")])
      .collect();
  });
  log::info!("gecko: app mode, profile {}, hosts {hosts}", profile.display());
  let profile = c_string(profile.to_string_lossy().as_bytes());
  let hosts = c_string(hosts);
  unsafe {
    ffi::gv_init_app(on_event, on_host_request, on_message, profile.as_ptr(), hosts.as_ptr());
  }
}

/// gv_open_app's and gv_set_scripts's JSON.
fn scripts_json(scripts: &[InitScript]) -> CString {
  let origins = APP_ORIGINS.with(|origins| origins.borrow().clone());
  let scripts = scripts
    .iter()
    .map(|script| serde_json::json!({"script": script.source, "mainFrameOnly": script.main_frame_only}))
    .collect::<Vec<_>>();
  c_string(serde_json::json!({"scripts": scripts, "origins": origins}).to_string())
}

extern "C" fn on_event(handle: *mut c_void, kind: *const c_char, value: *const c_char) {
  let kind = c_str(kind);
  let value = c_str(value);
  if handle.is_null() {
    log::info!("gecko: {kind}");
    return;
  }
  let Some(host) = host_of(handle) else {
    return;
  };
  let key = handle as usize;
  match kind.as_str() {
    "location" => {
      SESSIONS.with(|sessions| {
        if let Some(live) = sessions.borrow_mut().get_mut(&key) {
          live.location = Url::parse(&value).ok();
        }
      });
    }
    "title" => host.title_changed(value),
    "pagestart" | "pagestop" => {
      let url = Url::parse(&value)
        .ok()
        .or_else(|| SESSIONS.with(|sessions| sessions.borrow().get(&key).and_then(|live| live.location.clone())));
      if let Some(url) = url {
        let event = if kind == "pagestart" { PageLoadEvent::Started } else { PageLoadEvent::Finished };
        host.page_load(url, event);
      }
    }
    "crash" | "loaderror" => log::warn!("gecko: {kind} {value}"),
    _ => {}
  }
}

extern "C" fn on_message(handle: *mut c_void, body: *const c_char, url: *const c_char) {
  if let Some(host) = host_of(handle) {
    host.ipc_message(&c_str(url), c_str(body));
  }
}

extern "C" fn on_host_request(
  handle: *mut c_void,
  request_id: *const c_char,
  url: *const c_char,
  method: *const c_char,
  headers_json: *const c_char,
  body_base64: *const c_char,
) {
  let request_id = c_str(request_id);
  let Some(host) = host_of(handle) else {
    reply(&request_id, None);
    return;
  };
  let url = c_str(url);
  let request = build_request(&url, &c_str(method), &c_str(headers_json), &c_str(body_base64));
  let scheme = Url::parse(&url)
    .ok()
    .and_then(|url| url.host_str().and_then(|host| host.split('.').next()).map(str::to_owned));
  let (Some(request), Some(scheme)) = (request, scheme) else {
    log::warn!("gecko: malformed request to {url}");
    reply(&request_id, None);
    return;
  };
  host.scheme_request(
    &scheme,
    request,
    Box::new(move |response| on_main_thread(move || reply(&request_id, Some(response)))),
  );
}

fn build_request(url: &str, method: &str, headers_json: &str, body: &str) -> Option<Request<Vec<u8>>> {
  let headers: Vec<(String, String)> = serde_json::from_str(headers_json).ok()?;
  let mut builder = Request::builder().method(method).uri(url);
  for (name, value) in headers {
    builder = builder.header(name, value);
  }
  builder.body(BASE64.decode(body).ok()?).ok()
}

/// Answer a host request; `None` fails it.
fn reply(request_id: &str, response: Option<Response<Cow<'static, [u8]>>>) {
  let request_id = c_string(request_id);
  let Some(response) = response else {
    unsafe { ffi::gv_host_reply(request_id.as_ptr(), 0, c"[]".as_ptr(), c"".as_ptr()) };
    return;
  };
  let headers = response
    .headers()
    .iter()
    .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
    .collect::<Vec<_>>();
  let headers = c_string(serde_json::to_string(&headers).expect("headers serialize"));
  let body = c_string(BASE64.encode(response.body()));
  unsafe {
    ffi::gv_host_reply(
      request_id.as_ptr(),
      i32::from(response.status().as_u16()),
      headers.as_ptr(),
      body.as_ptr(),
    );
  }
}

/// Run `work` on the main thread, later.
fn on_main_thread(work: impl FnOnce() + Send + 'static) {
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

/// One Gecko page, shown in a window.
pub struct Session {
  label: String,
  handle: *mut c_void,
}

impl std::fmt::Debug for Session {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Session").field("label", &self.label).finish()
  }
}

impl Session {
  /// Open a session in `ns_window`.
  ///
  /// # Safety
  ///
  /// `ns_window` must be a live `NSWindow*`, and this must run on the main
  /// thread after [`init`].
  pub unsafe fn open(ns_window: *mut c_void, options: OpenOptions, host: Box<dyn EngineHost>) -> Self {
    let url = c_string(options.url.as_str());
    let scripts = scripts_json(&options.init_scripts);
    log::info!(
      "gecko: open {} at {} with {} init scripts ({} bytes)",
      options.label,
      options.url,
      options.init_scripts.len(),
      scripts.as_bytes().len()
    );
    let handle = unsafe { ffi::gv_open_app(ns_window, url.as_ptr(), scripts.as_ptr()) };
    SESSIONS.with(|sessions| {
      sessions.borrow_mut().insert(
        handle as usize,
        Live {
          host: Rc::from(host),
          location: None,
        },
      );
    });
    let session = Self {
      label: options.label,
      handle,
    };
    if let Some(frame) = options.frame {
      session.set_frame(frame);
    }
    if !options.visible {
      session.set_hidden(true);
    }
    session
  }

  pub fn set_frame(&self, frame: Frame) {
    unsafe { ffi::gv_set_frame(self.handle, frame.x, frame.y, frame.width, frame.height) };
  }

  pub fn load(&self, url: &str) {
    let url = c_string(url);
    unsafe { ffi::gv_load(self.handle, url.as_ptr()) };
  }

  pub fn eval(&self, script: &str) {
    let script = c_string(script);
    unsafe { ffi::gv_eval(self.handle, script.as_ptr()) };
  }

  pub fn set_init_scripts(&self, scripts: Vec<InitScript>) {
    let scripts = scripts_json(&scripts);
    unsafe { ffi::gv_set_scripts(self.handle, scripts.as_ptr()) };
  }

  pub fn set_hidden(&self, hidden: bool) {
    unsafe { ffi::gv_set_hidden(self.handle, i32::from(hidden)) };
  }

  pub fn focus(&self) {
    // The glue focuses a session when it is clicked; there is no call for it.
    log::debug!("gecko: {} focus", self.label);
  }

  pub fn reload(&self) {
    unsafe { ffi::gv_reload(self.handle) };
  }

  pub fn go_back(&self) {
    unsafe { ffi::gv_go_back(self.handle) };
  }

  pub fn go_forward(&self) {
    unsafe { ffi::gv_go_forward(self.handle) };
  }
}

impl Drop for Session {
  fn drop(&mut self) {
    SESSIONS.with(|sessions| sessions.borrow_mut().remove(&(self.handle as usize)));
    unsafe { ffi::gv_close(self.handle) };
  }
}
