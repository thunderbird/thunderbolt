/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! The boundary between the runtime and Gecko.
//!
//! Everything the runtime asks of a page goes through [`Session`]; everything a
//! page tells the runtime comes back through [`EngineHost`]. Both sides run on
//! the main thread. A session is a GeckoView session (`glue/geckoview_glue.h`)
//! in one of two `gecko-helper` processes: the app helper, which serves the
//! app's `<scheme>.localhost` hosts from the runtime instead of the network,
//! or the web helper, a private profile for pages from the web, which can't
//! reach those hosts or IPC.

use std::{
  borrow::Cow,
  cell::RefCell,
  collections::HashMap,
  ffi::{CStr, CString, c_char, c_void},
  rc::Rc,
};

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
  /// The page's content process, or the whole helper, died. Reloading opens
  /// the page again (in a new helper, if it was the helper).
  fn process_terminated(&self);
  /// The top document is about to load `url`; returning false cancels it.
  fn navigation_requested(&self, url: &Url) -> bool;
  /// The page called `window.ipc.postMessage(body)`; `page_url` is the
  /// sending document's URL, which Tauri checks against its capabilities.
  fn ipc_message(&self, page_url: &str, body: String);
  /// The page requested `http(s)://<scheme>.localhost/...`. `scheme` is the
  /// host's first label; `request` carries the full URL, method, headers and
  /// body. Gecko waits for `responder` to be called.
  fn scheme_request(&self, scheme: &str, request: Request<Vec<u8>>, responder: Responder);
  /// The page asked to open `url` in a new tab or window (link menu,
  /// Command-click, `target=_blank`, `window.open`).
  fn new_window_requested(&self, url: Url);
  /// A report with no Tauri event; see [`crate::on_page_status`].
  fn page_status(&self, kind: &str, value: &str);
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
  /// Open in the web helper: a private session for a page from the web, with
  /// no app hosts, init scripts or IPC.
  pub web: bool,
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

/// A live session's host side, by glue handle.
struct Live {
  host: Rc<dyn EngineHost>,
  /// The last top-level location, for page load events.
  location: Option<Url>,
  can_go_back: bool,
  can_go_forward: bool,
}

thread_local! {
  static SESSIONS: RefCell<HashMap<usize, Live>> = RefCell::new(HashMap::new());
  static APP_ORIGINS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// The host of the session behind `handle`, if it is still open.
fn host_of(handle: *mut c_void) -> Option<Rc<dyn EngineHost>> {
  SESSIONS.with(|sessions| {
    sessions
      .borrow()
      .get(&(handle as usize))
      .map(|live| live.host.clone())
  })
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

/// Start dragging `ns_window` from the left mouse-down one of its Gecko views
/// got, if the button is still held. False when there is no such press.
pub(crate) fn start_window_drag(ns_window: *mut c_void) -> bool {
  // SAFETY: `ns_window` is a live NSWindow, and window closures run on the
  // main thread.
  unsafe { ffi::gv_start_window_drag(ns_window) != 0 }
}

/// Set up both helpers for the app `identifier`: the app helper serves
/// `schemes` as `<scheme>.localhost`. Neither starts before its first session.
/// Call once, on the main thread, before any session.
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
      .flat_map(|scheme| {
        [
          format!("https://{scheme}.localhost"),
          format!("http://{scheme}.localhost"),
        ]
      })
      .collect();
  });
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
      host.page_status(&kind, &value);
    }
    "title" => host.title_changed(value),
    "cangoback" | "cangoforward" => SESSIONS.with(|sessions| {
      if let Some(live) = sessions.borrow_mut().get_mut(&key) {
        let can = value == "true";
        if kind == "cangoback" {
          live.can_go_back = can;
        } else {
          live.can_go_forward = can;
        }
      }
      host.page_status(&kind, &value);
    }),
    "pagestart" | "pagestop" => {
      let url = Url::parse(&value).ok().or_else(|| {
        SESSIONS.with(|sessions| {
          sessions
            .borrow()
            .get(&key)
            .and_then(|live| live.location.clone())
        })
      });
      if let Some(url) = url {
        let event = if kind == "pagestart" {
          PageLoadEvent::Started
        } else {
          PageLoadEvent::Finished
        };
        host.page_load(url, event);
      }
    }
    "crash" => {
      log::warn!("gecko: crash");
      host.process_terminated();
    }
    "newtab" => match Url::parse(&value) {
      Ok(url) => host.new_window_requested(url),
      Err(_) => log::info!("gecko: new tab for an unparsable URL ignored"),
    },
    "progress" | "security" => host.page_status(&kind, &value),
    "loaderror" => {
      log::warn!("gecko: loaderror {value}");
      host.page_status(&kind, &value);
    }
    _ => {}
  }
}

extern "C" fn on_navigation(handle: *mut c_void, url: *const c_char) -> std::ffi::c_int {
  let Some(host) = host_of(handle) else {
    return 0;
  };
  let url = c_str(url);
  // Gecko only asks about loads it can make; one Url can't parse goes ahead.
  let allow = Url::parse(&url).map_or(true, |url| host.navigation_requested(&url));
  if !allow {
    log::info!("gecko: navigation to {url} refused");
  }
  i32::from(allow)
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
  body: *const u8,
  body_length: usize,
) {
  let request_id = c_str(request_id);
  let Some(host) = host_of(handle) else {
    reply(&request_id, None);
    return;
  };
  let url = c_str(url);
  let body = if body.is_null() || body_length == 0 {
    Vec::new()
  } else {
    // SAFETY: the glue passes body_length bytes at body, valid for this call.
    unsafe { std::slice::from_raw_parts(body, body_length) }.to_vec()
  };
  let request = build_request(&url, &c_str(method), &c_str(headers_json), body);
  let scheme = Url::parse(&url).ok().and_then(|url| {
    url
      .host_str()
      .and_then(|host| host.split('.').next())
      .map(str::to_owned)
  });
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

fn build_request(
  url: &str,
  method: &str,
  headers_json: &str,
  body: Vec<u8>,
) -> Option<Request<Vec<u8>>> {
  let headers: Vec<(String, String)> = serde_json::from_str(headers_json).ok()?;
  let mut builder = Request::builder().method(method).uri(url);
  for (name, value) in headers {
    builder = builder.header(name, value);
  }
  builder.body(body).ok()
}

/// Answer a host request; `None` fails it.
fn reply(request_id: &str, response: Option<Response<Cow<'static, [u8]>>>) {
  let request_id = c_string(request_id);
  let Some(response) = response else {
    unsafe { ffi::gv_host_reply(request_id.as_ptr(), 0, c"[]".as_ptr(), std::ptr::null(), 0) };
    return;
  };
  let headers = response
    .headers()
    .iter()
    .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
    .collect::<Vec<_>>();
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

/// Stops loading the session at `address` ([`Session::address`]). Main thread only.
pub(crate) fn stop(address: usize) {
  if SESSIONS.with(|sessions| sessions.borrow().contains_key(&address)) {
    unsafe { ffi::gv_stop(address as *mut c_void) };
  }
}

/// Sets the text of the native link menu and page dialogs, in the app's
/// language; AppKit doesn't translate custom button titles. `dialog` is keyed
/// as `gv_set_label` in `geckoview_glue.h` documents. Main thread only.
pub fn set_labels(open_in_new_tab: &str, copy_link: &str, dialog: &[(String, String)]) {
  let open_in_new_tab = c_string(open_in_new_tab);
  let copy_link = c_string(copy_link);
  unsafe { ffi::gv_set_menu_labels(open_in_new_tab.as_ptr(), copy_link.as_ptr()) };
  for (key, value) in dialog {
    let key = c_string(key.as_str());
    let value = c_string(value.as_str());
    unsafe { ffi::gv_set_label(key.as_ptr(), value.as_ptr()) };
  }
}

/// One Gecko page, shown in a window.
pub struct Session {
  label: String,
  handle: *mut c_void,
}

impl std::fmt::Debug for Session {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Session")
      .field("label", &self.label)
      .finish()
  }
}

impl Session {
  /// Open a session in `ns_window`.
  ///
  /// # Safety
  ///
  /// `ns_window` must be a live `NSWindow*`, and this must run on the main
  /// thread after [`init`].
  pub unsafe fn open(
    ns_window: *mut c_void,
    options: OpenOptions,
    host: Box<dyn EngineHost>,
  ) -> Self {
    let url = c_string(options.url.as_str());
    let scripts = scripts_json(&options.init_scripts);
    log::info!(
      "gecko: open {} at {} in the {} helper with {} init scripts",
      options.label,
      options.url,
      if options.web { "web" } else { "app" },
      options.init_scripts.len(),
    );
    let handle = if options.web {
      unsafe { ffi::gv_open(ns_window, url.as_ptr(), std::ptr::null_mut()) }
    } else {
      unsafe { ffi::gv_open_app(ns_window, url.as_ptr(), scripts.as_ptr()) }
    };
    SESSIONS.with(|sessions| {
      sessions.borrow_mut().insert(
        handle as usize,
        Live {
          host: Rc::from(host),
          location: None,
          can_go_back: false,
          can_go_forward: false,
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

  /// The glue's handle, for [`stop`] from `with_webview`.
  pub(crate) fn address(&self) -> usize {
    self.handle as usize
  }

  /// Whether the session's history can go back, as Gecko last reported.
  pub fn can_go_back(&self) -> bool {
    self.history(|live| live.can_go_back)
  }

  /// Whether the session's history can go forward, as Gecko last reported.
  pub fn can_go_forward(&self) -> bool {
    self.history(|live| live.can_go_forward)
  }

  fn history(&self, read: impl FnOnce(&Live) -> bool) -> bool {
    SESSIONS.with(|sessions| {
      sessions
        .borrow()
        .get(&(self.handle as usize))
        .is_some_and(read)
    })
  }
}

impl Drop for Session {
  fn drop(&mut self) {
    SESSIONS.with(|sessions| sessions.borrow_mut().remove(&(self.handle as usize)));
    unsafe { ffi::gv_close(self.handle) };
  }
}
