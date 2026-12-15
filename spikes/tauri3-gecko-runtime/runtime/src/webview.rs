/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Webviews: one Gecko session each, plus the Tauri handlers it reports to.

use std::{
  borrow::Cow,
  collections::HashMap,
  fmt,
  rc::Rc,
  sync::{Arc, Mutex},
};

use http::{Request, Response, StatusCode};
use tauri_runtime::{
  Cookie, Error, Result, UserEvent, WebviewDispatch,
  dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize, Position, Rect, Size},
  webview::{
    DetachedWebview, DocumentTitleChangedHandler, NavigationHandler, NewWindowFeatures,
    NewWindowHandler, NewWindowResponse, OnPageLoadHandler, OnWebContentProcessTerminateHandler,
    PageLoadEvent, PendingWebview, UriSchemeProtocolHandler,
    WebContentProcessTermination, WebContentProcessTerminationReason, WebviewIpcHandler,
  },
  window::WindowId,
};
use tauri_utils::config::Color;
use url::Url;

use crate::{
  Context, GeckoRuntime, MainThread,
  engine::{EngineHost, Frame, InitScript, OpenOptions, Responder, Session},
};

/// The platform webview passed to `with_webview`, on the main thread.
#[derive(Debug, Clone)]
pub struct Webview {
  pub label: String,
  session: usize,
}

impl Webview {
  /// Stops loading the page. Tauri's webview has no call for it.
  pub fn stop(&self) {
    crate::engine::stop(self.session);
  }
}

/// The Tauri callbacks of one webview. Main thread only; cloned out of the
/// state before being called, so they can call back into the runtime.
pub(crate) struct Handlers<T: UserEvent> {
  uri_scheme_protocols: HashMap<String, Box<UriSchemeProtocolHandler>>,
  ipc_handler: Option<WebviewIpcHandler<T, GeckoRuntime<T>>>,
  navigation_handler: Option<Box<NavigationHandler>>,
  on_page_load_handler: Option<Box<OnPageLoadHandler>>,
  document_title_changed_handler: Option<Box<DocumentTitleChangedHandler>>,
  new_window_handler: Option<Box<NewWindowHandler<T, GeckoRuntime<T>>>>,
  on_web_content_process_terminate_handler: Option<Box<OnWebContentProcessTerminateHandler>>,
}

pub(crate) struct WebviewEntry<T: UserEvent> {
  pub label: String,
  pub window_id: WindowId,
  session: Session,
  url: String,
  /// `None` fills the window, as a window's own webview does.
  frame: Option<Frame>,
  handlers: Rc<Handlers<T>>,
}

impl<T: UserEvent> fmt::Debug for WebviewEntry<T> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("WebviewEntry")
      .field("label", &self.label)
      .field("url", &self.url)
      .finish_non_exhaustive()
  }
}

fn logical_frame(rect: Rect, scale_factor: f64) -> Frame {
  let position: LogicalPosition<f64> = rect.position.to_logical(scale_factor);
  let size: LogicalSize<f64> = rect.size.to_logical(scale_factor);
  Frame {
    x: position.x,
    y: position.y,
    width: size.width,
    height: size.height,
  }
}

fn window_frame(window: &tao::window::Window) -> Frame {
  let size: LogicalSize<f64> = window
    .inner_size()
    .to_logical(crate::window::scale_factor(window));
  Frame {
    x: 0.0,
    y: 0.0,
    width: size.width,
    height: size.height,
  }
}

/// Create a webview in `window_id`. `fill` makes it the window's own webview,
/// sized with the window; otherwise it's a child at its `bounds`.
pub(crate) fn create<T: UserEvent>(
  ctx: &Context<T>,
  main: &MainThread<T>,
  window_id: WindowId,
  pending: PendingWebview<T, GeckoRuntime<T>>,
  fill: bool,
) -> Result<DetachedWebview<T, GeckoRuntime<T>>> {
  let id = ctx.next_id();
  let label = pending.label;
  let attributes = pending.webview_attributes;

  let (native_window, scale_factor, fill_frame) = {
    let state = main.state.borrow();
    let window = &state
      .windows
      .get(&window_id)
      .ok_or(Error::WindowNotFound)?
      .window;
    (
      crate::window::engine_window(window),
      crate::window::scale_factor(window),
      window_frame(window),
    )
  };
  let frame = match (fill, attributes.bounds) {
    (false, Some(bounds)) => Some(logical_frame(bounds, scale_factor)),
    _ => None,
  };

  let init_scripts = attributes
    .initialization_scripts
    .into_iter()
    .map(|script| InitScript {
      source: script.script,
      main_frame_only: script.for_main_frame_only,
    })
    .collect();
  let schemes = pending.uri_scheme_protocols.keys().cloned().collect();
  // An incognito webview shows the web: it runs in the web helper's private
  // profile, where pages can't reach the app's hosts or IPC.
  let web = attributes.incognito;
  let handlers = Rc::new(Handlers {
    uri_scheme_protocols: pending.uri_scheme_protocols,
    ipc_handler: pending.ipc_handler,
    navigation_handler: pending.navigation_handler,
    on_page_load_handler: pending.on_page_load_handler,
    document_title_changed_handler: pending.document_title_changed_handler,
    new_window_handler: pending.new_window_handler,
    on_web_content_process_terminate_handler: pending.on_web_content_process_terminate_handler,
  });

  let window_id_cell = Arc::new(Mutex::new(window_id));
  let dispatcher = GeckoWebviewDispatcher {
    context: ctx.clone(),
    window_id: window_id_cell,
    webview_id: id,
  };
  // SAFETY: `native_window` comes from a window this runtime holds (its
  // NSWindow on macOS), and webviews are created on the main thread after
  // the runtime's `init`.
  let session = unsafe {
    Session::open(
      native_window,
      OpenOptions {
        label: label.clone(),
        url: pending.url.clone(),
        frame: Some(frame.unwrap_or(fill_frame)),
        visible: true,
        init_scripts,
        schemes,
        web,
      },
      Box::new(WebviewHost {
        label: label.clone(),
        dispatcher: dispatcher.clone(),
      }),
    )
  };

  main.state.borrow_mut().webviews.insert(
    id,
    WebviewEntry {
      label: label.clone(),
      window_id,
      session,
      url: pending.url,
      frame,
      handlers,
    },
  );

  Ok(DetachedWebview { label, dispatcher })
}

/// Resize the webviews that fill `window_id` to its new size.
pub(crate) fn fill_window<T: UserEvent>(main: &MainThread<T>, window_id: WindowId) {
  let state = main.state.borrow();
  let Some(entry) = state.windows.get(&window_id) else {
    return;
  };
  let frame = window_frame(&entry.window);
  for webview in state.webviews.values() {
    if webview.window_id == window_id && webview.frame.is_none() {
      webview.session.set_frame(frame);
    }
  }
}

/// Routes a session's reports to its Tauri handlers.
struct WebviewHost<T: UserEvent> {
  label: String,
  dispatcher: GeckoWebviewDispatcher<T>,
}

impl<T: UserEvent> WebviewHost<T> {
  fn handlers(&self) -> Option<Rc<Handlers<T>>> {
    let state = self.dispatcher.context.main_state();
    let state = state.borrow();
    state
      .webviews
      .get(&self.dispatcher.webview_id)
      .map(|entry| entry.handlers.clone())
  }

  fn detached(&self) -> DetachedWebview<T, GeckoRuntime<T>> {
    DetachedWebview {
      label: self.label.clone(),
      dispatcher: self.dispatcher.clone(),
    }
  }
}

impl<T: UserEvent> EngineHost for WebviewHost<T> {
  fn page_load(&self, url: Url, event: PageLoadEvent) {
    if let Some(entry) = self
      .dispatcher
      .context
      .main_state()
      .borrow_mut()
      .webviews
      .get_mut(&self.dispatcher.webview_id)
    {
      entry.url = url.to_string();
    }
    if let Some(handlers) = self.handlers()
      && let Some(handler) = &handlers.on_page_load_handler
    {
      handler(url, event);
    }
  }

  fn title_changed(&self, title: String) {
    if let Some(handlers) = self.handlers()
      && let Some(handler) = &handlers.document_title_changed_handler
    {
      handler(title);
    }
  }

  fn process_terminated(&self) {
    if let Some(handlers) = self.handlers()
      && let Some(handler) = &handlers.on_web_content_process_terminate_handler
    {
      handler(WebContentProcessTermination {
        reason: WebContentProcessTerminationReason::Crashed,
        ..Default::default()
      });
    }
  }

  fn navigation_requested(&self, url: &Url) -> bool {
    self
      .handlers()
      .and_then(|handlers| {
        handlers
          .navigation_handler
          .as_ref()
          .map(|handler| handler(url))
      })
      .unwrap_or(true)
  }

  fn ipc_message(&self, page_url: &str, body: String) {
    let Some(handlers) = self.handlers() else {
      return;
    };
    let Some(handler) = &handlers.ipc_handler else {
      return;
    };
    match Request::builder().uri(page_url).body(body) {
      Ok(request) => handler(self.detached(), request),
      Err(error) => log::warn!("gecko: IPC message from an invalid URL {page_url}: {error}"),
    }
  }

  fn new_window_requested(&self, url: Url) {
    let Some(handlers) = self.handlers() else {
      return;
    };
    let Some(handler) = &handlers.new_window_handler else {
      return;
    };
    match handler(url, NewWindowFeatures::new(None, None, ())) {
      NewWindowResponse::Deny => {}
      // There is no default window to open, and a created one would need
      // Gecko's opener session, which this runtime doesn't hand out.
      #[cfg(target_os = "macos")]
      NewWindowResponse::Create { .. } => {
        log::info!("gecko: {} asked for a new window, which isn't supported", self.label);
      }
      NewWindowResponse::Allow => {
        log::info!("gecko: {} asked for a new window, which isn't supported", self.label);
      }
    }
  }

  fn page_status(&self, kind: &str, value: &str) {
    crate::report_page_status(&self.label, kind, value);
  }

  fn scheme_request(&self, scheme: &str, request: Request<Vec<u8>>, responder: Responder) {
    let handlers = self.handlers();
    match handlers
      .as_ref()
      .and_then(|handlers| handlers.uri_scheme_protocols.get(scheme))
    {
      Some(handler) => handler(&self.label, request, responder),
      None => responder(
        Response::builder()
          .status(StatusCode::NOT_FOUND)
          .body(Cow::Borrowed(&[][..]))
          .expect("a static response is valid"),
      ),
    }
  }
}

/// Sends commands to one webview.
#[derive(Debug)]
pub struct GeckoWebviewDispatcher<T: UserEvent> {
  context: Context<T>,
  window_id: Arc<Mutex<WindowId>>,
  webview_id: u32,
}

impl<T: UserEvent> Clone for GeckoWebviewDispatcher<T> {
  fn clone(&self) -> Self {
    Self {
      context: self.context.clone(),
      window_id: self.window_id.clone(),
      webview_id: self.webview_id,
    }
  }
}

impl<T: UserEvent> GeckoWebviewDispatcher<T> {
  /// Run `f` with this webview's entry on the main thread.
  fn with_entry<R: Send + 'static>(
    &self,
    f: impl FnOnce(&mut WebviewEntry<T>, &MainThread<T>) -> R + Send + 'static,
  ) -> Result<R> {
    let id = self.webview_id;
    self
      .context
      .on_main(move |main| {
        // Take the entry out while `f` runs, so the session can't find the
        // state borrowed if Gecko answers synchronously.
        let mut entry = main.state.borrow_mut().webviews.remove(&id)?;
        let result = f(&mut entry, main);
        main.state.borrow_mut().webviews.insert(id, entry);
        Some(result)
      })?
      .ok_or(Error::FailedToSendMessage)
  }

  fn set_frame(&self, update: impl FnOnce(Frame, f64) -> Frame + Send + 'static) -> Result<()> {
    self.with_entry(move |entry, main| {
      let state = main.state.borrow();
      let Some(window) = state.windows.get(&entry.window_id) else {
        return;
      };
      let current = entry.frame.unwrap_or_else(|| window_frame(&window.window));
      let frame = update(current, crate::window::scale_factor(&window.window));
      entry.frame = Some(frame);
      entry.session.set_frame(frame);
    })
  }

  fn frame(&self) -> Result<(Frame, f64)> {
    self
      .with_entry(|entry, main| {
        let state = main.state.borrow();
        state.windows.get(&entry.window_id).map(|window| {
          (
            entry.frame.unwrap_or_else(|| window_frame(&window.window)),
            crate::window::scale_factor(&window.window),
          )
        })
      })?
      .ok_or(Error::WindowNotFound)
  }
}

impl<T: UserEvent> Context<T> {
  pub(crate) fn main_state(&self) -> &std::cell::RefCell<crate::State<T>> {
    &self.main.state
  }
}

impl<T: UserEvent> WebviewDispatch<T> for GeckoWebviewDispatcher<T> {
  type Runtime = GeckoRuntime<T>;

  fn run_on_main_thread<F: FnOnce() + Send + 'static>(&self, f: F) -> Result<()> {
    self.context.post(move |_| f())
  }

  fn with_webview<F: FnOnce(Webview) + Send + 'static>(&self, f: F) -> Result<()> {
    let webview = self.with_entry(|entry, _| Webview {
      label: entry.label.clone(),
      session: entry.session.address(),
    })?;
    self.context.post(move |_| f(webview))
  }

  // GeckoView for macOS has no inspector window; remote debugging is the way in.
  fn open_devtools(&self) {}

  fn close_devtools(&self) {}

  fn is_devtools_open(&self) -> Result<bool> {
    Ok(false)
  }

  fn url(&self) -> Result<String> {
    self.with_entry(|entry, _| entry.url.clone())
  }

  fn bounds(&self) -> Result<Rect> {
    let (frame, _) = self.frame()?;
    Ok(Rect {
      position: LogicalPosition::new(frame.x, frame.y).into(),
      size: LogicalSize::new(frame.width, frame.height).into(),
    })
  }

  fn position(&self) -> Result<PhysicalPosition<i32>> {
    let (frame, scale_factor) = self.frame()?;
    Ok(LogicalPosition::new(frame.x, frame.y).to_physical(scale_factor))
  }

  fn size(&self) -> Result<PhysicalSize<u32>> {
    let (frame, scale_factor) = self.frame()?;
    Ok(LogicalSize::new(frame.width, frame.height).to_physical(scale_factor))
  }

  fn navigate(&self, url: Url) -> Result<()> {
    self.with_entry(move |entry, _| {
      entry.session.load(url.as_str());
      entry.url = url.to_string();
    })
  }

  fn reload(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.reload())
  }

  fn go_back(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.go_back())
  }

  fn can_go_back(&self) -> Result<bool> {
    self.with_entry(|entry, _| entry.session.can_go_back())
  }

  fn go_forward(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.go_forward())
  }

  fn can_go_forward(&self) -> Result<bool> {
    self.with_entry(|entry, _| entry.session.can_go_forward())
  }

  fn print(&self) -> Result<()> {
    Ok(())
  }

  fn close(&self) -> Result<()> {
    let id = self.webview_id;
    self.context.on_main(move |main| {
      let entry = main.state.borrow_mut().webviews.remove(&id);
      drop(entry);
    })
  }

  fn set_bounds(&self, bounds: Rect) -> Result<()> {
    self.set_frame(move |_, scale_factor| logical_frame(bounds, scale_factor))
  }

  fn set_size(&self, size: Size) -> Result<()> {
    self.set_frame(move |frame, scale_factor| {
      let size: LogicalSize<f64> = size.to_logical(scale_factor);
      Frame {
        width: size.width,
        height: size.height,
        ..frame
      }
    })
  }

  fn set_position(&self, position: Position) -> Result<()> {
    self.set_frame(move |frame, scale_factor| {
      let position: LogicalPosition<f64> = position.to_logical(scale_factor);
      Frame {
        x: position.x,
        y: position.y,
        ..frame
      }
    })
  }

  fn set_focus(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.focus())
  }

  fn hide(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.set_hidden(true))
  }

  fn show(&self) -> Result<()> {
    self.with_entry(|entry, _| entry.session.set_hidden(false))
  }

  fn eval_script<S: Into<String>>(&self, script: S) -> Result<()> {
    let script = script.into();
    self.with_entry(move |entry, _| entry.session.eval(&script))
  }

  fn eval_script_with_callback<S: Into<String>>(
    &self,
    script: S,
    _callback: impl Fn(String) + Send + 'static,
  ) -> Result<()> {
    // The session has no result channel yet: run it, never call back.
    self.eval_script(script)
  }

  fn reparent(&self, _window_id: WindowId) -> Result<()> {
    Err(Error::FailedToSendMessage)
  }

  fn cookies_for_url(&self, _url: Url) -> Result<Vec<Cookie<'static>>> {
    Ok(Vec::new())
  }

  fn cookies(&self) -> Result<Vec<Cookie<'static>>> {
    Ok(Vec::new())
  }

  fn set_cookie(&self, _cookie: Cookie<'_>) -> Result<()> {
    Ok(())
  }

  fn delete_cookie(&self, _cookie: Cookie<'_>) -> Result<()> {
    Ok(())
  }

  fn set_auto_resize(&self, _auto_resize: bool) -> Result<()> {
    Ok(())
  }

  fn set_zoom(&self, _scale_factor: f64) -> Result<()> {
    Ok(())
  }

  fn set_background_color(&self, _color: Option<Color>) -> Result<()> {
    Ok(())
  }

  fn clear_all_browsing_data(&self) -> Result<()> {
    Ok(())
  }
}
