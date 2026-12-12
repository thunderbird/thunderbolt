/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Spike: a Tauri 3 runtime whose webviews are GeckoView sessions, on macOS
//! (GeckoView for macOS) and Android.
//!
//! Tao owns the windows and the event loop, as in `tauri-runtime-wry`. Each
//! webview is a Gecko [`engine::Session`] shown in its window. Select it with
//! `tauri::Builder::default().runtime(tauri_runtime_gecko::Gecko::default())`;
//! on Android, start the app with [`android_binding!`] instead of
//! `#[tauri::mobile_entry_point]`, which only knows Wry.
//!
//! Threading: all window and webview state lives on the main thread, in
//! [`MainThread`]. Dispatchers reach it with [`Context::on_main`], which runs
//! the closure in place on the main thread and posts it to the event loop
//! (and waits) from any other. State is never borrowed while Tauri's
//! callbacks run, since they call straight back into the runtime. On Android
//! the main thread is tao's event loop thread, not Android's UI thread; the
//! engine bridges the two.

#[cfg(not(any(target_os = "macos", target_os = "android")))]
compile_error!("tauri-runtime-gecko supports macOS (GeckoView for macOS) and Android");

pub mod engine;
mod webview;
mod window;

use std::{
  cell::RefCell,
  collections::{BTreeMap, HashMap},
  fmt,
  marker::PhantomData,
  sync::{
    Arc,
    atomic::{AtomicU32, Ordering},
    mpsc::channel,
  },
  thread::{ThreadId, current},
};

use raw_window_handle::{DisplayHandle, HandleError};
use tao::{
  event::{Event, StartCause, WindowEvent as TaoWindowEvent},
  event_loop::{
    ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy as TaoEventLoopProxy,
    EventLoopWindowTarget,
  },
  monitor::MonitorHandle,
  platform::run_return::EventLoopExtRunReturn,
  window::WindowId as TaoWindowId,
};
#[cfg(target_os = "macos")]
use tao::platform::macos::{EventLoopExtMacOS, EventLoopWindowTargetExtMacOS};
#[cfg(target_os = "macos")]
use tauri_runtime::ActivationPolicy;
use tauri_runtime::{
  DeviceEventFilter, Error, EventLoopProxy, ExitRequestedEventAction, Result,
  RunEvent, Runtime, RuntimeHandle, RuntimeInitArgs, RuntimeInitAttrs, UserEvent,
  dpi::{PhysicalPosition, PhysicalRect},
  monitor::Monitor,
  webview::{DetachedWebview, PendingWebview},
  window::{DetachedWindow, PendingWindow, RawWindow, WindowEvent, WindowId},
};
use tauri_utils::Theme;

pub use engine::set_labels;

#[cfg(target_os = "android")]
#[doc(hidden)]
pub use {engine::backend::setup as android_setup, tao};

/// Starts the Android app on this runtime, in place of
/// `#[tauri::mobile_entry_point]` (which calls Wry's binding). `$main` is the
/// app's entry point; the app's activity must extend
/// `net.thunderbird.geckoruntime.GeckoTauriActivity`, which calls these
/// bindings through `net.thunderbird.geckoruntime.Rust`.
///
/// Expands, in the app crate, to tao's lifecycle bindings and the two JNI
/// functions Tauri's `PluginManager` calls.
#[cfg(target_os = "android")]
#[macro_export]
macro_rules! android_binding {
  ($main:ident) => {
    // Tao's macro expands to a block, so it goes in a function, as in
    // `#[tauri::mobile_entry_point]`; the `#[no_mangle]` functions it
    // defines are exported all the same.
    #[allow(dead_code)]
    fn __tauri_runtime_gecko_android_binding() {
      $crate::tao::android_binding!(
        net_thunderbird,
        geckoruntime,
        Rust,
        $crate::android_setup,
        $main,
        $crate::tao
      );
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_tauri_plugin_PluginManager_handlePluginResponse(
      mut env: $crate::tao::platform::android::prelude::JNIEnv,
      _: $crate::tao::platform::android::prelude::JClass,
      id: i32,
      success: $crate::tao::platform::android::prelude::JString,
      error: $crate::tao::platform::android::prelude::JString,
    ) {
      ::tauri::handle_android_plugin_response(&mut env, id, success, error);
    }

    #[unsafe(no_mangle)]
    pub extern "system" fn Java_app_tauri_plugin_PluginManager_sendChannelData(
      mut env: $crate::tao::platform::android::prelude::JNIEnv,
      _: $crate::tao::platform::android::prelude::JClass,
      id: i64,
      data: $crate::tao::platform::android::prelude::JString,
    ) {
      ::tauri::send_channel_data(&mut env, id, data);
    }
  };
}
pub use webview::{GeckoWebviewDispatcher, Webview};
pub use window::{GeckoWindowBuilder, GeckoWindowDispatcher};

type PageStatusListener = dyn Fn(&str, &str, &str) + Send + Sync;

static PAGE_STATUS_LISTENER: std::sync::OnceLock<Box<PageStatusListener>> =
  std::sync::OnceLock::new();

/// Receives what a page reports that Tauri has no event for, as
/// `(webview label, kind, value)`: `location` (the URL, also after
/// `pushState` or a fragment link), `cangoback` and `cangoforward` (`true` or
/// `false`), `progress` (0-100), `security` (`secure` or `insecure`) and
/// `loaderror` (JSON `{ "error", "url" }`, the error an nsresult). Called on
/// the main thread. Only the first listener is kept.
pub fn on_page_status(listener: impl Fn(&str, &str, &str) + Send + Sync + 'static) {
  if PAGE_STATUS_LISTENER.set(Box::new(listener)).is_err() {
    log::warn!("gecko: a page status listener is already set");
  }
}

pub(crate) fn report_page_status(label: &str, kind: &str, value: &str) {
  if let Some(listener) = PAGE_STATUS_LISTENER.get() {
    listener(label, kind, value);
  }
}

/// The invoke system is Tauri's default (`fetch` to `ipc.localhost`, served by
/// the `ipc` scheme handler, falling back to `window.ipc.postMessage`), so this
/// runtime needs no `Builder::invoke_system` override.
///
/// Selects and configures the Gecko runtime: pass it to `tauri::Builder::runtime`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Gecko {}

impl<T: UserEvent> RuntimeInitAttrs<T> for Gecko {
  type Runtime = GeckoRuntime<T>;
}

impl<T: UserEvent> From<Gecko> for tauri_runtime::dynamic::DynRuntimeInitAttrs<T> {
  fn from(attrs: Gecko) -> Self {
    Self::new(attrs)
  }
}

/// What the event loop receives besides tao's own events.
pub enum Message<T: UserEvent> {
  /// Work posted from another thread, run on the main thread.
  Task(Box<dyn FnOnce() + Send>),
  UserEvent(T),
  RequestExit(i32),
  /// Ask Tauri first, as clicking the close button does.
  CloseWindow(WindowId),
  /// Close without asking.
  DestroyWindow(WindowId),
}

// Only so `EventLoopWindowTarget<Message<T>>` is `Clone` (its derive bounds
// `T: Clone`); tao never clones a message. `tauri-runtime-wry` does the same.
impl<T: UserEvent> Clone for Message<T> {
  fn clone(&self) -> Self {
    match self {
      Self::UserEvent(event) => Self::UserEvent(event.clone()),
      Self::RequestExit(code) => Self::RequestExit(*code),
      Self::CloseWindow(id) => Self::CloseWindow(*id),
      Self::DestroyWindow(id) => Self::DestroyWindow(*id),
      Self::Task(_) => unreachable!("tao never clones a message"),
    }
  }
}

impl<T: UserEvent> fmt::Debug for Message<T> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    match self {
      Self::Task(_) => f.write_str("Task"),
      Self::UserEvent(event) => f.debug_tuple("UserEvent").field(event).finish(),
      Self::RequestExit(code) => f.debug_tuple("RequestExit").field(code).finish(),
      Self::CloseWindow(id) => f.debug_tuple("CloseWindow").field(id).finish(),
      Self::DestroyWindow(id) => f.debug_tuple("DestroyWindow").field(id).finish(),
    }
  }
}

pub(crate) struct WindowEntry {
  pub label: String,
  pub window: tao::window::Window,
}

pub(crate) struct State<T: UserEvent> {
  pub windows: BTreeMap<WindowId, WindowEntry>,
  pub tao_ids: HashMap<TaoWindowId, WindowId>,
  pub webviews: BTreeMap<u32, webview::WebviewEntry<T>>,
}

/// Main-thread-only state. Shared through [`Context`] so dispatchers can be
/// `Send`, but only ever touched on the main thread (`on_main` checks).
pub(crate) struct MainThread<T: UserEvent> {
  pub window_target: EventLoopWindowTarget<Message<T>>,
  pub state: RefCell<State<T>>,
}

// SAFETY: every access goes through `Context::on_main`, which only runs on the
// main thread.
unsafe impl<T: UserEvent> Send for MainThread<T> {}
unsafe impl<T: UserEvent> Sync for MainThread<T> {}

pub(crate) struct Context<T: UserEvent> {
  pub proxy: TaoEventLoopProxy<Message<T>>,
  main_thread_id: ThreadId,
  next_id: Arc<AtomicU32>,
  main: Arc<MainThread<T>>,
}

impl<T: UserEvent> Clone for Context<T> {
  fn clone(&self) -> Self {
    Self {
      proxy: self.proxy.clone(),
      main_thread_id: self.main_thread_id,
      next_id: self.next_id.clone(),
      main: self.main.clone(),
    }
  }
}

impl<T: UserEvent> fmt::Debug for Context<T> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("Context")
      .field("main_thread_id", &self.main_thread_id)
      .finish_non_exhaustive()
  }
}

impl<T: UserEvent> Context<T> {
  pub fn next_id(&self) -> u32 {
    self.next_id.fetch_add(1, Ordering::Relaxed)
  }

  fn is_main_thread(&self) -> bool {
    current().id() == self.main_thread_id
  }

  /// Run `f` on the main thread and return its result: in place when already
  /// there, otherwise through the event loop, blocking until it ran.
  pub fn on_main<R: Send + 'static>(
    &self,
    f: impl FnOnce(&MainThread<T>) -> R + Send + 'static,
  ) -> Result<R> {
    if self.is_main_thread() {
      return Ok(f(&self.main));
    }
    let (tx, rx) = channel();
    let main = self.main.clone();
    self.send(Message::Task(Box::new(move || {
      let _ = tx.send(f(&main));
    })))?;
    rx.recv().map_err(|_| Error::FailedToReceiveMessage)
  }

  /// Run `f` on the main thread without waiting for it.
  pub fn post(&self, f: impl FnOnce(&MainThread<T>) + Send + 'static) -> Result<()> {
    if self.is_main_thread() {
      f(&self.main);
      return Ok(());
    }
    let main = self.main.clone();
    self.send(Message::Task(Box::new(move || f(&main))))
  }

  pub fn send(&self, message: Message<T>) -> Result<()> {
    self
      .proxy
      .send_event(message)
      .map_err(|_| Error::FailedToSendMessage)
  }

  fn create_window<F: Fn(RawWindow) + Send + 'static>(
    &self,
    pending: PendingWindow<T, GeckoRuntime<T>>,
    after_window_creation: Option<F>,
  ) -> Result<DetachedWindow<T, GeckoRuntime<T>>> {
    let ctx = self.clone();
    let id = WindowId::from(self.next_id());
    self.on_main(move |main| window::create(&ctx, main, id, pending, after_window_creation))?
  }

  fn create_webview(
    &self,
    window_id: WindowId,
    pending: PendingWebview<T, GeckoRuntime<T>>,
  ) -> Result<DetachedWebview<T, GeckoRuntime<T>>> {
    let ctx = self.clone();
    self.on_main(move |main| webview::create(&ctx, main, window_id, pending, false))?
  }
}

pub(crate) fn monitor(handle: MonitorHandle) -> Monitor {
  let size = handle.size();
  let position = handle.position();
  Monitor {
    name: handle.name(),
    size,
    position,
    work_area: PhysicalRect { position, size },
    // tao reports 1.0 on Android (see window::scale_factor).
    #[cfg(target_os = "android")]
    scale_factor: engine::backend::density(),
    #[cfg(not(target_os = "android"))]
    scale_factor: handle.scale_factor(),
  }
}

pub(crate) fn tao_theme(theme: Option<Theme>) -> Option<tao::window::Theme> {
  match theme {
    Some(Theme::Dark) => Some(tao::window::Theme::Dark),
    Some(_) => Some(tao::window::Theme::Light),
    None => None,
  }
}

pub(crate) fn tauri_theme(theme: tao::window::Theme) -> Theme {
  match theme {
    tao::window::Theme::Dark => Theme::Dark,
    _ => Theme::Light,
  }
}

/// Sends events to the event loop.
#[derive(Debug, Clone)]
pub struct EventProxy<T: UserEvent>(TaoEventLoopProxy<Message<T>>);

impl<T: UserEvent> EventLoopProxy<T> for EventProxy<T> {
  fn send_event(&self, event: T) -> Result<()> {
    self
      .0
      .send_event(Message::UserEvent(event))
      .map_err(|_| Error::EventLoopClosed)
  }
}

/// A handle to the Gecko runtime, usable from any thread.
#[derive(Debug, Clone)]
pub struct GeckoHandle<T: UserEvent> {
  context: Context<T>,
}

impl<T: UserEvent> RuntimeHandle<T> for GeckoHandle<T> {
  type Runtime = GeckoRuntime<T>;

  fn create_proxy(&self) -> EventProxy<T> {
    EventProxy(self.context.proxy.clone())
  }

  #[cfg(target_os = "macos")]
  fn set_activation_policy(&self, activation_policy: ActivationPolicy) -> Result<()> {
    self.context.post(move |main| {
      main
        .window_target
        .set_activation_policy_at_runtime(tao_activation_policy(activation_policy))
    })
  }

  #[cfg(target_os = "macos")]
  fn set_dock_visibility(&self, visible: bool) -> Result<()> {
    self
      .context
      .post(move |main| main.window_target.set_dock_visibility(visible))
  }

  fn request_exit(&self, code: i32) -> Result<()> {
    self.context.send(Message::RequestExit(code))
  }

  fn create_window<F: Fn(RawWindow) + Send + 'static>(
    &self,
    pending: PendingWindow<T, Self::Runtime>,
    after_window_creation: Option<F>,
  ) -> Result<DetachedWindow<T, Self::Runtime>> {
    self.context.create_window(pending, after_window_creation)
  }

  fn create_webview(
    &self,
    window_id: WindowId,
    pending: PendingWebview<T, Self::Runtime>,
  ) -> Result<DetachedWebview<T, Self::Runtime>> {
    self.context.create_webview(window_id, pending)
  }

  fn run_on_main_thread<F: FnOnce() + Send + 'static>(&self, f: F) -> Result<()> {
    self.context.post(move |_| f())
  }

  fn display_handle(&self) -> std::result::Result<DisplayHandle<'_>, HandleError> {
    #[cfg(target_os = "macos")]
    return Ok(DisplayHandle::appkit());
    #[cfg(target_os = "android")]
    return Ok(DisplayHandle::android());
  }

  fn primary_monitor(&self) -> Result<Option<Monitor>> {
    self
      .context
      .on_main(|main| main.window_target.primary_monitor().map(monitor))
  }

  fn monitor_from_point(&self, x: f64, y: f64) -> Result<Option<Monitor>> {
    self
      .context
      .on_main(move |main| main.window_target.monitor_from_point(x, y).map(monitor))
  }

  fn available_monitors(&self) -> Result<Vec<Monitor>> {
    self.context.on_main(|main| {
      main
        .window_target
        .available_monitors()
        .map(monitor)
        .collect()
    })
  }

  fn cursor_position(&self) -> Result<PhysicalPosition<f64>> {
    self
      .context
      .on_main(|main| main.window_target.cursor_position())?
      .map_err(|_| Error::FailedToGetCursorPosition)
  }

  fn set_theme(&self, theme: Option<Theme>) {
    let _ = self
      .context
      .post(move |main| main.window_target.set_theme(tao_theme(theme)));
  }

  #[cfg(target_os = "macos")]
  fn show(&self) -> Result<()> {
    self
      .context
      .post(|main| main.window_target.show_application())
  }

  #[cfg(target_os = "macos")]
  fn hide(&self) -> Result<()> {
    self
      .context
      .post(|main| main.window_target.hide_application())
  }

  fn set_device_event_filter(&self, filter: DeviceEventFilter) {
    let _ = self.context.post(move |main| {
      main
        .window_target
        .set_device_event_filter(tao_device_event_filter(filter))
    });
  }

  /// Custom schemes are served as `http(s)://<scheme>.localhost`: the Gecko
  /// parent process answers those requests itself (they never reach the
  /// network), and an http(s) origin is one QuotaManager accepts, so
  /// IndexedDB and OPFS work for the app.
  fn custom_scheme_url(&self, scheme: &str, https: bool) -> String {
    format!(
      "{}://{scheme}.localhost",
      if https { "https" } else { "http" }
    )
  }

  /// Gecko hands the embedder every request body, Android included.
  fn custom_protocol_ipc(&self) -> bool {
    true
  }

  fn webview_version(&self) -> Result<String> {
    #[cfg(target_os = "macos")]
    return Ok("GeckoView for macOS (spike)".into());
    #[cfg(target_os = "android")]
    return Ok("GeckoView for Android (spike)".into());
  }

  /// Finds a class of the app's own, through the activity's class loader, as
  /// `tauri-runtime-wry` does.
  #[cfg(target_os = "android")]
  fn find_class<'a>(
    &self,
    env: &mut jni::JNIEnv<'a>,
    activity: &jni::objects::JObject<'_>,
    name: impl Into<String>,
  ) -> std::result::Result<jni::objects::JClass<'a>, jni::errors::Error> {
    let name = env.new_string(name.into().replace('/', "."))?;
    let class = env
      .call_method(
        activity,
        "getAppClass",
        "(Ljava/lang/String;)Ljava/lang/Class;",
        &[(&name).into()],
      )?
      .l()?;
    Ok(class.into())
  }

  /// Runs `f` on Android's UI thread with the activity. There is no system
  /// WebView, so its third argument is null; Tauri's `PluginManager` takes
  /// that.
  #[cfg(target_os = "android")]
  fn run_on_android_context<F>(&self, f: F)
  where
    F: FnOnce(&mut jni::JNIEnv, &jni::objects::JObject, &jni::objects::JObject) + Send + 'static,
  {
    engine::backend::run_on_ui(Box::new(f));
  }

  #[cfg(target_os = "macos")]
  fn fetch_data_store_identifiers<F: FnOnce(Vec<[u8; 16]>) + Send + 'static>(
    &self,
    cb: F,
  ) -> Result<()> {
    cb(Vec::new());
    Ok(())
  }

  #[cfg(target_os = "macos")]
  fn remove_data_store<F: FnOnce(Result<()>) + Send + 'static>(
    &self,
    _uuid: [u8; 16],
    cb: F,
  ) -> Result<()> {
    cb(Ok(()));
    Ok(())
  }
}

#[cfg(target_os = "macos")]
fn tao_activation_policy(policy: ActivationPolicy) -> tao::platform::macos::ActivationPolicy {
  match policy {
    ActivationPolicy::Regular => tao::platform::macos::ActivationPolicy::Regular,
    ActivationPolicy::Accessory => tao::platform::macos::ActivationPolicy::Accessory,
    ActivationPolicy::Prohibited => tao::platform::macos::ActivationPolicy::Prohibited,
    _ => tao::platform::macos::ActivationPolicy::Regular,
  }
}

fn tao_device_event_filter(filter: DeviceEventFilter) -> tao::event_loop::DeviceEventFilter {
  match filter {
    DeviceEventFilter::Always => tao::event_loop::DeviceEventFilter::Always,
    DeviceEventFilter::Never => tao::event_loop::DeviceEventFilter::Never,
    DeviceEventFilter::Unfocused => tao::event_loop::DeviceEventFilter::Unfocused,
  }
}

/// The Gecko runtime: tao's event loop plus the main-thread state.
pub struct GeckoRuntime<T: UserEvent> {
  context: Context<T>,
  event_loop: EventLoop<Message<T>>,
}

impl<T: UserEvent> fmt::Debug for GeckoRuntime<T> {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("GeckoRuntime")
      .field("context", &self.context)
      .finish_non_exhaustive()
  }
}

impl<T: UserEvent> Runtime<T> for GeckoRuntime<T> {
  type WindowDispatcher = GeckoWindowDispatcher<T>;
  type WebviewDispatcher = GeckoWebviewDispatcher<T>;
  type Handle = GeckoHandle<T>;
  type EventLoopProxy = EventProxy<T>;
  type RuntimeWebviewAttributes = ();
  type Webview = Webview;
  type RuntimeInitAttrs = Gecko;
  type WindowOpener = ();

  fn new(args: RuntimeInitArgs<Gecko>) -> Result<Self> {
    let event_loop = EventLoopBuilder::<Message<T>>::with_user_event().build();
    #[cfg(target_os = "android")]
    {
      let proxy = std::sync::Mutex::new(event_loop.create_proxy());
      engine::backend::set_main_thread_poster(move |task| {
        let _ = proxy.lock().unwrap().send_event(Message::Task(task));
      });
    }
    engine::init(&args.identifier, &args.custom_schemes);
    let main = Arc::new(MainThread {
      window_target: (*event_loop).clone(),
      state: RefCell::new(State {
        windows: BTreeMap::new(),
        tao_ids: HashMap::new(),
        webviews: BTreeMap::new(),
      }),
    });
    Ok(Self {
      context: Context {
        proxy: event_loop.create_proxy(),
        main_thread_id: current().id(),
        next_id: Arc::new(AtomicU32::new(0)),
        main,
      },
      event_loop,
    })
  }

  fn create_proxy(&self) -> EventProxy<T> {
    EventProxy(self.event_loop.create_proxy())
  }

  fn handle(&self) -> GeckoHandle<T> {
    GeckoHandle {
      context: self.context.clone(),
    }
  }

  fn create_window<F: Fn(RawWindow) + Send + 'static>(
    &self,
    pending: PendingWindow<T, Self>,
    after_window_creation: Option<F>,
  ) -> Result<DetachedWindow<T, Self>> {
    self.context.create_window(pending, after_window_creation)
  }

  fn create_webview(
    &self,
    window_id: WindowId,
    pending: PendingWebview<T, Self>,
  ) -> Result<DetachedWebview<T, Self>> {
    self.context.create_webview(window_id, pending)
  }

  fn primary_monitor(&self) -> Option<Monitor> {
    self.event_loop.primary_monitor().map(monitor)
  }

  fn monitor_from_point(&self, x: f64, y: f64) -> Option<Monitor> {
    self.event_loop.monitor_from_point(x, y).map(monitor)
  }

  fn available_monitors(&self) -> Vec<Monitor> {
    self.event_loop.available_monitors().map(monitor).collect()
  }

  fn cursor_position(&self) -> Result<PhysicalPosition<f64>> {
    self
      .event_loop
      .cursor_position()
      .map_err(|_| Error::FailedToGetCursorPosition)
  }

  fn set_theme(&self, theme: Option<Theme>) {
    self.event_loop.set_theme(tao_theme(theme));
  }

  #[cfg(target_os = "macos")]
  fn set_activation_policy(&mut self, activation_policy: ActivationPolicy) {
    self
      .event_loop
      .set_activation_policy(tao_activation_policy(activation_policy));
  }

  #[cfg(target_os = "macos")]
  fn set_activate_ignoring_other_apps(&mut self, ignore: bool) {
    self.event_loop.set_activate_ignoring_other_apps(ignore);
  }

  #[cfg(target_os = "macos")]
  fn set_dock_visibility(&mut self, visible: bool) {
    self.event_loop.set_dock_visibility(visible);
  }

  #[cfg(target_os = "macos")]
  fn show(&self) {
    self.event_loop.show_application();
  }

  #[cfg(target_os = "macos")]
  fn hide(&self) {
    self.event_loop.hide_application();
  }

  fn set_device_event_filter(&mut self, filter: DeviceEventFilter) {
    self
      .event_loop
      .set_device_event_filter(tao_device_event_filter(filter));
  }

  #[cfg(not(target_os = "android"))]
  fn run_iteration<F: FnMut(RunEvent<T>) + 'static>(&mut self, mut callback: F) {
    let context = self.context.clone();
    self.event_loop.run_return(|event, _target, control_flow| {
      *control_flow = ControlFlow::Wait;
      let cleared = matches!(event, Event::MainEventsCleared);
      handle_event(&context, event, control_flow, &mut callback);
      if cleared {
        *control_flow = ControlFlow::Exit;
      }
    });
  }

  fn run_return<F: FnMut(RunEvent<T>) + 'static>(mut self, mut callback: F) -> i32 {
    let context = self.context.clone();
    self.event_loop.run_return(|event, _target, control_flow| {
      *control_flow = ControlFlow::Wait;
      handle_event(&context, event, control_flow, &mut callback);
    })
  }

  fn run<F: FnMut(RunEvent<T>) + 'static>(self, mut callback: F) {
    let context = self.context.clone();
    self.event_loop.run(move |event, _target, control_flow| {
      *control_flow = ControlFlow::Wait;
      handle_event(&context, event, control_flow, &mut callback);
    })
  }
}

fn handle_event<T: UserEvent>(
  context: &Context<T>,
  event: Event<'_, Message<T>>,
  control_flow: &mut ControlFlow,
  callback: &mut dyn FnMut(RunEvent<T>),
) {
  match event {
    Event::NewEvents(StartCause::Init) => callback(RunEvent::Ready),
    Event::NewEvents(StartCause::Poll) => callback(RunEvent::Resumed),
    Event::MainEventsCleared => callback(RunEvent::MainEventsCleared),
    Event::LoopDestroyed => callback(RunEvent::Exit),
    Event::Opened { urls } => callback(RunEvent::Opened { urls }),
    #[cfg(target_os = "macos")]
    Event::Reopen {
      has_visible_windows,
      ..
    } => callback(RunEvent::Reopen {
      has_visible_windows,
    }),
    Event::UserEvent(message) => match message {
      Message::Task(task) => task(),
      Message::UserEvent(event) => callback(RunEvent::UserEvent(event)),
      Message::RequestExit(code) => request_exit(Some(code), control_flow, callback),
      Message::CloseWindow(id) => close_requested(context, id, control_flow, callback),
      Message::DestroyWindow(id) => destroy_window(context, id, control_flow, callback),
    },
    Event::WindowEvent {
      window_id, event, ..
    } => {
      let Some((id, label)) = window_label(context, window_id) else {
        return;
      };
      let event = match event {
        TaoWindowEvent::CloseRequested => {
          return close_requested(context, id, control_flow, callback);
        }
        TaoWindowEvent::Resized(size) => {
          webview::fill_window(&context.main, id);
          WindowEvent::Resized(size)
        }
        TaoWindowEvent::Moved(position) => WindowEvent::Moved(position),
        TaoWindowEvent::Focused(focused) => WindowEvent::Focused(focused),
        TaoWindowEvent::ScaleFactorChanged {
          scale_factor,
          new_inner_size,
        } => WindowEvent::ScaleFactorChanged {
          scale_factor,
          new_inner_size: *new_inner_size,
        },
        TaoWindowEvent::ThemeChanged(theme) => WindowEvent::ThemeChanged(tauri_theme(theme)),
        _ => return,
      };
      callback(RunEvent::WindowEvent { label, event });
    }
    _ => {}
  }
}

fn window_label<T: UserEvent>(
  context: &Context<T>,
  tao_id: TaoWindowId,
) -> Option<(WindowId, String)> {
  let state = context.main.state.borrow();
  let id = *state.tao_ids.get(&tao_id)?;
  Some((id, state.windows.get(&id)?.label.clone()))
}

fn close_requested<T: UserEvent>(
  context: &Context<T>,
  id: WindowId,
  control_flow: &mut ControlFlow,
  callback: &mut dyn FnMut(RunEvent<T>),
) {
  let Some(label) = context
    .main
    .state
    .borrow()
    .windows
    .get(&id)
    .map(|entry| entry.label.clone())
  else {
    return;
  };
  let (signal_tx, signal_rx) = channel();
  callback(RunEvent::WindowEvent {
    label,
    event: WindowEvent::CloseRequested { signal_tx },
  });
  let prevented = signal_rx.try_recv().unwrap_or(false);
  if !prevented {
    destroy_window(context, id, control_flow, callback);
  }
}

fn destroy_window<T: UserEvent>(
  context: &Context<T>,
  id: WindowId,
  control_flow: &mut ControlFlow,
  callback: &mut dyn FnMut(RunEvent<T>),
) {
  let (entry, sessions, no_windows_left) = {
    let mut state = context.main.state.borrow_mut();
    let Some(entry) = state.windows.remove(&id) else {
      return;
    };
    state.tao_ids.remove(&entry.window.id());
    let webview_ids: Vec<u32> = state
      .webviews
      .iter()
      .filter(|(_, webview)| webview.window_id == id)
      .map(|(webview_id, _)| *webview_id)
      .collect();
    let sessions: Vec<_> = webview_ids
      .into_iter()
      .filter_map(|webview_id| state.webviews.remove(&webview_id))
      .collect();
    (entry, sessions, state.windows.is_empty())
  };
  // Close the pages before their window goes away.
  drop(sessions);
  let label = entry.label.clone();
  drop(entry);
  callback(RunEvent::WindowEvent {
    label,
    event: WindowEvent::Destroyed,
  });
  if no_windows_left {
    request_exit(None, control_flow, callback);
  }
}

fn request_exit<T: UserEvent>(
  code: Option<i32>,
  control_flow: &mut ControlFlow,
  callback: &mut dyn FnMut(RunEvent<T>),
) {
  let (tx, rx) = channel();
  callback(RunEvent::ExitRequested { code, tx });
  if !matches!(rx.try_recv(), Ok(ExitRequestedEventAction::Prevent)) {
    *control_flow = match code {
      Some(code) if code != 0 => ControlFlow::ExitWithCode(code),
      _ => ControlFlow::Exit,
    };
  }
}

/// `RawWindow` carries no handles on macOS or Android, only its lifetime marker.
pub(crate) fn raw_window() -> RawWindow<'static> {
  RawWindow {
    _marker: &PhantomData,
  }
}
