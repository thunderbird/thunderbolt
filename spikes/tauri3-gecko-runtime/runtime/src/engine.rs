/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! The boundary between the runtime and Gecko.
//!
//! Everything the runtime asks of a page goes through [`Session`]; everything a
//! page tells the runtime comes back through [`EngineHost`]. Both sides run on
//! the runtime's main thread (the event loop's). Sessions come in two kinds:
//! app sessions, which serve the app's `<scheme>.localhost` hosts from the
//! runtime instead of the network and get IPC and initialization scripts, and
//! web sessions, private ones for pages from the web, which can't reach those
//! hosts or IPC.
//!
//! The platform half lives in `backend`:
//! - macOS (`engine/macos.rs`): the glue in `glue/`, which runs each kind of
//!   session in its own `gecko-helper` process and draws it into the window.
//! - Android (`engine/android.rs`): GeckoView's Java API, through the
//!   `GeckoBridge` class in `android/`. Gecko lives on Android's UI thread
//!   there, so calls are posted to it and its reports posted back.

use std::{borrow::Cow, cell::RefCell, collections::HashMap, ffi::c_void, rc::Rc};

use http::{Request, Response};
use tauri_runtime::webview::PageLoadEvent;
use url::Url;

#[cfg(target_os = "android")]
#[path = "engine/android.rs"]
pub(crate) mod backend;
#[cfg(target_os = "macos")]
#[path = "engine/macos.rs"]
pub(crate) mod backend;

#[cfg(target_os = "macos")]
pub(crate) use backend::start_window_drag;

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
  /// A private session for a page from the web, with no app hosts, init
  /// scripts or IPC.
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

/// A live session's host side, by backend handle.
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
fn host_of(handle: usize) -> Option<Rc<dyn EngineHost>> {
  SESSIONS.with(|sessions| {
    sessions
      .borrow()
      .get(&handle)
      .map(|live| live.host.clone())
  })
}

/// Set Gecko up for the app `identifier`, whose app sessions serve `schemes`
/// as `<scheme>.localhost`. Call once, on the main thread, before any session.
pub fn init(identifier: &str, schemes: &[String]) {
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
  let hosts = schemes
    .iter()
    .map(|scheme| format!("{scheme}.localhost"))
    .collect::<Vec<_>>();
  backend::init(identifier, &hosts);
}

/// In a debug build, makes the dev server an app session opens on (Tauri's
/// `devUrl`, e.g. `http://localhost:1420`) an app origin, so its pages get the
/// init scripts and IPC that `<scheme>.localhost` pages get. Only loopback
/// http(s) origins qualify, and only that exact origin is added.
fn trust_dev_server(url: &str) {
  if !cfg!(debug_assertions) {
    return;
  }
  let Some(origin) = dev_server_origin(url) else {
    return;
  };
  APP_ORIGINS.with(|origins| {
    let mut origins = origins.borrow_mut();
    if !origins.contains(&origin) {
      origins.push(origin);
    }
  });
}

/// `url`'s origin if it is a loopback http(s) server, as a dev server is.
fn dev_server_origin(url: &str) -> Option<String> {
  let url = Url::parse(url).ok()?;
  let loopback = match url.host()? {
    url::Host::Domain(domain) => domain == "localhost",
    url::Host::Ipv4(ip) => ip.is_loopback(),
    url::Host::Ipv6(ip) => ip.is_loopback(),
  };
  let http = matches!(url.scheme(), "http" | "https");
  (loopback && http).then(|| url.origin().ascii_serialization())
}

/// The scripts an app session runs, with the origins they run for, as the
/// fork's `GeckoView:Embedder:SetScripts` takes them.
fn scripts_json(scripts: &[InitScript]) -> String {
  let origins = APP_ORIGINS.with(|origins| origins.borrow().clone());
  let scripts = scripts
    .iter()
    .map(|script| serde_json::json!({"script": script.source, "mainFrameOnly": script.main_frame_only}))
    .collect::<Vec<_>>();
  serde_json::json!({"scripts": scripts, "origins": origins}).to_string()
}

/// A report from the session behind `handle`, or from Gecko itself when
/// `handle` is 0. Main thread only.
pub(crate) fn handle_event(handle: usize, kind: &str, value: &str) {
  if handle == 0 {
    log::info!("gecko: {kind}");
    return;
  }
  let Some(host) = host_of(handle) else {
    return;
  };
  match kind {
    "location" => {
      SESSIONS.with(|sessions| {
        if let Some(live) = sessions.borrow_mut().get_mut(&handle) {
          live.location = Url::parse(value).ok();
        }
      });
      host.page_status(kind, value);
    }
    "title" => host.title_changed(value.to_owned()),
    "cangoback" | "cangoforward" => {
      SESSIONS.with(|sessions| {
        if let Some(live) = sessions.borrow_mut().get_mut(&handle) {
          let can = value == "true";
          if kind == "cangoback" {
            live.can_go_back = can;
          } else {
            live.can_go_forward = can;
          }
        }
      });
      host.page_status(kind, value);
    }
    "pagestart" | "pagestop" => {
      let url = Url::parse(value).ok().or_else(|| {
        SESSIONS.with(|sessions| {
          sessions
            .borrow()
            .get(&handle)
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
    "newtab" => match Url::parse(value) {
      Ok(url) => host.new_window_requested(url),
      Err(_) => log::info!("gecko: new tab for an unparsable URL ignored"),
    },
    "progress" | "security" => host.page_status(kind, value),
    "loaderror" => {
      log::warn!("gecko: loaderror {value}");
      host.page_status(kind, value);
    }
    _ => {}
  }
}

/// Whether the session behind `handle` may load `url` as its top document.
/// Main thread only.
pub(crate) fn handle_navigation(handle: usize, url: &str) -> bool {
  let Some(host) = host_of(handle) else {
    return false;
  };
  // Gecko only asks about loads it can make; one Url can't parse goes ahead.
  let allow = Url::parse(url).map_or(true, |url| host.navigation_requested(&url));
  if !allow {
    log::info!("gecko: navigation to {url} refused");
  }
  allow
}

/// The page in the session behind `handle` called `window.ipc.postMessage`.
/// Main thread only.
pub(crate) fn handle_message(handle: usize, body: String, page_url: &str) {
  if let Some(host) = host_of(handle) {
    host.ipc_message(page_url, body);
  }
}

/// A request to one of the app's hosts from the session behind `handle`,
/// answered with [`backend::reply`] under `request_id`. Main thread only.
pub(crate) fn handle_host_request(
  handle: usize,
  request_id: String,
  url: &str,
  method: &str,
  headers: Vec<(String, String)>,
  body: Vec<u8>,
) {
  let Some(host) = host_of(handle) else {
    backend::reply(&request_id, None);
    return;
  };
  let request = build_request(url, method, headers, body);
  let scheme = Url::parse(url).ok().and_then(|url| {
    url
      .host_str()
      .and_then(|host| host.split('.').next())
      .map(str::to_owned)
  });
  let (Some(request), Some(scheme)) = (request, scheme) else {
    log::warn!("gecko: malformed request to {url}");
    backend::reply(&request_id, None);
    return;
  };
  host.scheme_request(
    &scheme,
    request,
    Box::new(move |response| {
      backend::on_main_thread(move || backend::reply(&request_id, Some(response)));
    }),
  );
}

fn build_request(
  url: &str,
  method: &str,
  headers: Vec<(String, String)>,
  body: Vec<u8>,
) -> Option<Request<Vec<u8>>> {
  let mut builder = Request::builder().method(method).uri(url);
  for (name, value) in headers {
    builder = builder.header(name, value);
  }
  builder.body(body).ok()
}

/// A response's headers, dropping any that aren't text.
fn response_headers(response: &Response<Cow<'static, [u8]>>) -> Vec<(String, String)> {
  response
    .headers()
    .iter()
    .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
    .collect()
}

/// Stops loading the session at `address` ([`Session::address`]). Main thread only.
pub(crate) fn stop(address: usize) {
  if SESSIONS.with(|sessions| sessions.borrow().contains_key(&address)) {
    backend::stop(address);
  }
}

/// Sets the text of the native link menu and page dialogs, in the app's
/// language; AppKit doesn't translate custom button titles. `dialog` is keyed
/// as `gv_set_label` in `geckoview_glue.h` documents. Main thread only; does
/// nothing on Android, where GeckoView's own prompts are used.
pub fn set_labels(open_in_new_tab: &str, copy_link: &str, dialog: &[(String, String)]) {
  backend::set_labels(open_in_new_tab, copy_link, dialog);
}

/// One Gecko page, shown in a window.
pub struct Session {
  label: String,
  handle: usize,
}

impl std::fmt::Debug for Session {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("Session")
      .field("label", &self.label)
      .finish()
  }
}

impl Session {
  /// Open a session in `window`: its `NSWindow*` on macOS; ignored on
  /// Android, where every session is in the app's one activity.
  ///
  /// # Safety
  ///
  /// On macOS `window` must be a live `NSWindow*`. This must run on the main
  /// thread after [`init`].
  pub unsafe fn open(window: *mut c_void, options: OpenOptions, host: Box<dyn EngineHost>) -> Self {
    log::info!(
      "gecko: open {} at {} as a {} session with {} init scripts",
      options.label,
      options.url,
      if options.web { "web" } else { "app" },
      options.init_scripts.len(),
    );
    if !options.web {
      trust_dev_server(&options.url);
    }
    let scripts = scripts_json(&options.init_scripts);
    // SAFETY: passed on from the caller.
    let handle = unsafe { backend::open(window, &options.url, options.web, &scripts) };
    SESSIONS.with(|sessions| {
      sessions.borrow_mut().insert(
        handle,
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
    backend::set_frame(self.handle, frame);
  }

  pub fn load(&self, url: &str) {
    backend::load(self.handle, url);
  }

  pub fn eval(&self, script: &str) {
    backend::eval(self.handle, script);
  }

  pub fn set_init_scripts(&self, scripts: Vec<InitScript>) {
    backend::set_scripts(self.handle, &scripts_json(&scripts));
  }

  pub fn set_hidden(&self, hidden: bool) {
    backend::set_hidden(self.handle, hidden);
  }

  pub fn focus(&self) {
    // The glue focuses a session when it is clicked; there is no call for it.
    log::debug!("gecko: {} focus", self.label);
  }

  pub fn reload(&self) {
    backend::reload(self.handle);
  }

  pub fn go_back(&self) {
    backend::go_back(self.handle);
  }

  pub fn go_forward(&self) {
    backend::go_forward(self.handle);
  }

  /// The backend's handle, for [`stop`] from `with_webview`.
  pub(crate) fn address(&self) -> usize {
    self.handle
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
    SESSIONS.with(|sessions| sessions.borrow().get(&self.handle).is_some_and(read))
  }
}

impl Drop for Session {
  fn drop(&mut self) {
    SESSIONS.with(|sessions| sessions.borrow_mut().remove(&self.handle));
    backend::close(self.handle);
  }
}

#[cfg(test)]
mod tests {
  use super::dev_server_origin;

  #[test]
  fn dev_server_origin_takes_loopback_http_origins() {
    assert_eq!(
      dev_server_origin("http://localhost:1420/").as_deref(),
      Some("http://localhost:1420")
    );
    assert_eq!(
      dev_server_origin("https://127.0.0.1:5173/chat").as_deref(),
      Some("https://127.0.0.1:5173")
    );
    assert_eq!(
      dev_server_origin("http://[::1]:1420").as_deref(),
      Some("http://[::1]:1420")
    );
  }

  #[test]
  fn dev_server_origin_refuses_everything_else() {
    assert_eq!(dev_server_origin("https://example.com/"), None);
    assert_eq!(dev_server_origin("http://tauri.localhost/"), None);
    assert_eq!(dev_server_origin("http://localhost.example.com/"), None);
    assert_eq!(dev_server_origin("file:///index.html"), None);
    assert_eq!(dev_server_origin("not a url"), None);
  }
}
