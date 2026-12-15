/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Windows: plain tao windows, as in `tauri-runtime-wry`.

#[cfg(target_os = "macos")]
use std::ptr::NonNull;

#[cfg(target_os = "macos")]
use raw_window_handle::{AppKitWindowHandle, RawWindowHandle};
use raw_window_handle::{HandleError, WindowHandle};
#[cfg(target_os = "macos")]
use tao::platform::macos::{WindowBuilderExtMacOS, WindowExtMacOS};
use tao::{
  dpi::{LogicalPosition as TaoLogicalPosition, LogicalSize as TaoLogicalSize},
  window::{Fullscreen, Window, WindowBuilder as TaoWindowBuilder},
};
use tauri_runtime::{
  Error, Icon, ProgressBarState, ResizeDirection, Result, UserAttentionType, UserEvent,
  WindowDispatch,
  dpi::{PhysicalPosition, PhysicalSize, Position, Size},
  monitor::Monitor,
  webview::{DetachedWebview, PendingWebview},
  window::{
    CursorIcon, DetachedWindow, DetachedWindowWebview, PendingWindow, RawWindow, WindowBuilder,
    WindowBuilderBase, WindowId, WindowSizeConstraints,
  },
};
use tauri_utils::{
  Theme, TitleBarStyle,
  config::{Color, WindowConfig},
};

use crate::{
  Context, GeckoRuntime, MainThread, Message, WindowEntry, monitor, raw_window, tao_theme,
  tauri_theme, webview,
};

/// What the engine opens a window's sessions in: its NSWindow on macOS.
/// Android has one activity, which the engine finds itself.
pub(crate) fn engine_window(window: &Window) -> *mut std::ffi::c_void {
  #[cfg(target_os = "macos")]
  return window.ns_window();
  #[cfg(target_os = "android")]
  {
    let _ = window;
    std::ptr::null_mut()
  }
}

/// The window's scale factor. tao reports 1.0 on Android, where it never
/// reads the display's configuration, so there it is the activity's density.
pub(crate) fn scale_factor(window: &Window) -> f64 {
  #[cfg(target_os = "macos")]
  return window.scale_factor();
  #[cfg(target_os = "android")]
  {
    let _ = window;
    crate::engine::backend::density()
  }
}

/// Builds a tao window.
#[derive(Debug, Clone, Default)]
pub struct GeckoWindowBuilder {
  inner: TaoWindowBuilder,
  center: bool,
  has_icon: bool,
  theme: Option<Theme>,
}

// SAFETY: the builder holds plain values until `build`, which runs on the main
// thread (`window::create`).
unsafe impl Send for GeckoWindowBuilder {}
unsafe impl Sync for GeckoWindowBuilder {}

impl GeckoWindowBuilder {
  fn map(mut self, f: impl FnOnce(TaoWindowBuilder) -> TaoWindowBuilder) -> Self {
    self.inner = f(self.inner);
    self
  }
}

impl WindowBuilderBase for GeckoWindowBuilder {}

impl WindowBuilder for GeckoWindowBuilder {
  fn new() -> Self {
    let builder = Self::default().focused(true);
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(TitleBarStyle::Visible);
    builder
  }

  fn with_config(config: &WindowConfig) -> Self {
    let mut builder = Self::new()
      .title(config.title.clone())
      .inner_size(config.width, config.height)
      .resizable(config.resizable)
      .maximizable(config.maximizable)
      .minimizable(config.minimizable)
      .closable(config.closable)
      .fullscreen(config.fullscreen)
      .focused(config.focus)
      .maximized(config.maximized)
      .visible(config.visible)
      .decorations(config.decorations)
      .always_on_top(config.always_on_top)
      .transparent(config.transparent)
      .shadow(config.shadow)
      .theme(config.theme);
    #[cfg(target_os = "macos")]
    {
      builder = builder
        .hidden_title(config.hidden_title)
        .title_bar_style(config.title_bar_style);
      if let Some(position) = &config.traffic_light_position {
        builder = builder.traffic_light_position(tauri_runtime::dpi::LogicalPosition::new(
          position.x, position.y,
        ));
      }
      if let Some(identifier) = &config.tabbing_identifier {
        builder = builder.tabbing_identifier(identifier);
      }
    }
    if let Some(color) = config.background_color {
      builder = builder.background_color(color);
    }
    if let (Some(min_width), Some(min_height)) = (config.min_width, config.min_height) {
      builder = builder.min_inner_size(min_width, min_height);
    }
    if let (Some(max_width), Some(max_height)) = (config.max_width, config.max_height) {
      builder = builder.max_inner_size(max_width, max_height);
    }
    if let (Some(x), Some(y)) = (config.x, config.y) {
      builder = builder.position(x, y);
    }
    if config.center {
      builder = builder.center();
    }
    builder
  }

  fn center(mut self) -> Self {
    self.center = true;
    self
  }

  fn position(self, x: f64, y: f64) -> Self {
    self.map(|b| b.with_position(TaoLogicalPosition::new(x, y)))
  }

  fn inner_size(self, width: f64, height: f64) -> Self {
    self.map(|b| b.with_inner_size(TaoLogicalSize::new(width, height)))
  }

  fn min_inner_size(self, min_width: f64, min_height: f64) -> Self {
    self.map(|b| b.with_min_inner_size(TaoLogicalSize::new(min_width, min_height)))
  }

  fn max_inner_size(self, max_width: f64, max_height: f64) -> Self {
    self.map(|b| b.with_max_inner_size(TaoLogicalSize::new(max_width, max_height)))
  }

  fn inner_size_constraints(self, _constraints: WindowSizeConstraints) -> Self {
    self
  }

  fn prevent_overflow(self) -> Self {
    self
  }

  fn prevent_overflow_with_margin(self, _margin: tauri_runtime::dpi::Size) -> Self {
    self
  }

  fn resizable(self, resizable: bool) -> Self {
    self.map(|b| b.with_resizable(resizable))
  }

  fn maximizable(self, maximizable: bool) -> Self {
    self.map(|b| b.with_maximizable(maximizable))
  }

  fn minimizable(self, minimizable: bool) -> Self {
    self.map(|b| b.with_minimizable(minimizable))
  }

  fn closable(self, closable: bool) -> Self {
    self.map(|b| b.with_closable(closable))
  }

  fn title<S: Into<String>>(self, title: S) -> Self {
    let title = title.into();
    self.map(|b| b.with_title(title))
  }

  fn fullscreen(self, fullscreen: bool) -> Self {
    self.map(|b| b.with_fullscreen(fullscreen.then_some(Fullscreen::Borderless(None))))
  }

  fn focused(self, focused: bool) -> Self {
    self.map(|b| b.with_focused(focused))
  }

  fn focusable(self, focusable: bool) -> Self {
    self.map(|b| b.with_focusable(focusable))
  }

  fn maximized(self, maximized: bool) -> Self {
    self.map(|b| b.with_maximized(maximized))
  }

  fn visible(self, visible: bool) -> Self {
    self.map(|b| b.with_visible(visible))
  }

  fn transparent(self, transparent: bool) -> Self {
    self.map(|b| b.with_transparent(transparent))
  }

  fn decorations(self, decorations: bool) -> Self {
    self.map(|b| b.with_decorations(decorations))
  }

  fn always_on_bottom(self, always_on_bottom: bool) -> Self {
    self.map(|b| b.with_always_on_bottom(always_on_bottom))
  }

  fn always_on_top(self, always_on_top: bool) -> Self {
    self.map(|b| b.with_always_on_top(always_on_top))
  }

  fn visible_on_all_workspaces(self, visible_on_all_workspaces: bool) -> Self {
    self.map(|b| b.with_visible_on_all_workspaces(visible_on_all_workspaces))
  }

  fn content_protected(self, protected: bool) -> Self {
    self.map(|b| b.with_content_protection(protected))
  }

  fn icon(mut self, _icon: Icon) -> Result<Self> {
    // macOS windows have no icon; the app's icon is the bundle's.
    self.has_icon = true;
    Ok(self)
  }

  fn skip_taskbar(self, _skip: bool) -> Self {
    self
  }

  fn background_color(self, color: Color) -> Self {
    self.map(|b| b.with_background_color(color.into()))
  }

  fn shadow(self, enable: bool) -> Self {
    #[cfg(target_os = "macos")]
    return self.map(|b| b.with_has_shadow(enable));
    #[cfg(target_os = "android")]
    {
      let _ = enable;
      self
    }
  }

  #[cfg(target_os = "macos")]
  fn parent(self, _parent: *mut std::ffi::c_void) -> Self {
    self
  }

  #[cfg(target_os = "macos")]
  fn title_bar_style(self, style: TitleBarStyle) -> Self {
    let (transparent, fullsize) = title_bar_flags(style);
    self.map(|b| {
      b.with_titlebar_transparent(transparent)
        .with_fullsize_content_view(fullsize)
    })
  }

  #[cfg(target_os = "macos")]
  fn traffic_light_position<P: Into<tauri_runtime::dpi::Position>>(self, position: P) -> Self {
    let position = position.into();
    self.map(|b| b.with_traffic_light_inset(position))
  }

  #[cfg(target_os = "macos")]
  fn hidden_title(self, hidden: bool) -> Self {
    self.map(|b| b.with_title_hidden(hidden))
  }

  #[cfg(target_os = "macos")]
  fn tabbing_identifier(self, identifier: &str) -> Self {
    self.map(|b| b.with_tabbing_identifier(identifier))
  }

  /// Android has one activity, which shows every window.
  #[cfg(target_os = "android")]
  fn activity_name<S: Into<String>>(self, _class_name: S) -> Self {
    self
  }

  #[cfg(target_os = "android")]
  fn created_by_activity_name<S: Into<String>>(self, _class_name: S) -> Self {
    self
  }

  fn theme(mut self, theme: Option<Theme>) -> Self {
    self.theme = theme;
    self.map(|b| b.with_theme(tao_theme(theme)))
  }

  fn window_classname<S: Into<String>>(self, _window_classname: S) -> Self {
    self
  }

  fn no_redirection_bitmap(self, _enable: bool) -> Self {
    self
  }

  fn has_icon(&self) -> bool {
    self.has_icon
  }

  fn get_theme(&self) -> Option<Theme> {
    self.theme
  }
}

/// Create a window, and its webview when the pending window has one.
pub(crate) fn create<T: UserEvent, F: Fn(RawWindow) + Send + 'static>(
  ctx: &Context<T>,
  main: &MainThread<T>,
  id: WindowId,
  pending: PendingWindow<T, GeckoRuntime<T>>,
  after_window_creation: Option<F>,
) -> Result<DetachedWindow<T, GeckoRuntime<T>>> {
  let label = pending.label;
  let builder = pending.window_builder;
  let window = builder
    .inner
    .build(&main.window_target)
    .map_err(|error| Error::CreateWindow(Box::new(error)))?;
  if builder.center {
    center(&window);
  }
  if let Some(after_window_creation) = after_window_creation {
    after_window_creation(raw_window());
  }
  {
    let mut state = main.state.borrow_mut();
    state.tao_ids.insert(window.id(), id);
    state.windows.insert(
      id,
      WindowEntry {
        label: label.clone(),
        window,
      },
    );
  }

  let webview = match pending.webview {
    Some(pending_webview) => {
      let use_https_scheme = pending_webview.webview_attributes.use_https_scheme;
      let devtools = pending_webview.webview_attributes.devtools;
      Some(DetachedWindowWebview {
        webview: webview::create(ctx, main, id, pending_webview, true)?,
        use_https_scheme,
        devtools,
      })
    }
    None => None,
  };

  Ok(DetachedWindow {
    id,
    label,
    dispatcher: GeckoWindowDispatcher {
      context: ctx.clone(),
      window_id: id,
    },
    webview,
  })
}

fn center(window: &Window) {
  let Some(monitor) = window.current_monitor() else {
    return;
  };
  let screen = monitor.size();
  let size = window.outer_size();
  let origin = monitor.position();
  window.set_outer_position(tao::dpi::PhysicalPosition::new(
    origin.x + (screen.width as i32 - size.width as i32) / 2,
    origin.y + (screen.height as i32 - size.height as i32) / 2,
  ));
}

/// Sends commands to one window.
#[derive(Debug)]
pub struct GeckoWindowDispatcher<T: UserEvent> {
  context: Context<T>,
  window_id: WindowId,
}

impl<T: UserEvent> Clone for GeckoWindowDispatcher<T> {
  fn clone(&self) -> Self {
    Self {
      context: self.context.clone(),
      window_id: self.window_id,
    }
  }
}

impl<T: UserEvent> GeckoWindowDispatcher<T> {
  /// Run `f` with the tao window on the main thread.
  fn window<R: Send + 'static>(&self, f: impl FnOnce(&Window) -> R + Send + 'static) -> Result<R> {
    let id = self.window_id;
    self
      .context
      .on_main(move |main| {
        main
          .state
          .borrow()
          .windows
          .get(&id)
          .map(|entry| f(&entry.window))
      })?
      .ok_or(Error::WindowNotFound)
  }
}

impl<T: UserEvent> WindowDispatch<T> for GeckoWindowDispatcher<T> {
  type Runtime = GeckoRuntime<T>;
  type WindowBuilder = GeckoWindowBuilder;

  fn run_on_main_thread<F: FnOnce() + Send + 'static>(&self, f: F) -> Result<()> {
    self.context.post(move |_| f())
  }

  fn scale_factor(&self) -> Result<f64> {
    self.window(scale_factor)
  }

  fn inner_position(&self) -> Result<PhysicalPosition<i32>> {
    self
      .window(|w| w.inner_position())?
      .map_err(|_| Error::WindowNotFound)
  }

  fn outer_position(&self) -> Result<PhysicalPosition<i32>> {
    self
      .window(|w| w.outer_position())?
      .map_err(|_| Error::WindowNotFound)
  }

  fn inner_size(&self) -> Result<PhysicalSize<u32>> {
    self.window(|w| w.inner_size())
  }

  fn outer_size(&self) -> Result<PhysicalSize<u32>> {
    self.window(|w| w.outer_size())
  }

  fn is_fullscreen(&self) -> Result<bool> {
    self.window(|w| w.fullscreen().is_some())
  }

  fn is_minimized(&self) -> Result<bool> {
    self.window(|w| w.is_minimized())
  }

  fn is_maximized(&self) -> Result<bool> {
    self.window(|w| w.is_maximized())
  }

  fn is_focused(&self) -> Result<bool> {
    self.window(|w| w.is_focused())
  }

  fn is_decorated(&self) -> Result<bool> {
    self.window(|w| w.is_decorated())
  }

  fn is_resizable(&self) -> Result<bool> {
    self.window(|w| w.is_resizable())
  }

  fn is_maximizable(&self) -> Result<bool> {
    self.window(|w| w.is_maximizable())
  }

  fn is_minimizable(&self) -> Result<bool> {
    self.window(|w| w.is_minimizable())
  }

  fn is_closable(&self) -> Result<bool> {
    self.window(|w| w.is_closable())
  }

  fn is_visible(&self) -> Result<bool> {
    self.window(|w| w.is_visible())
  }

  fn is_enabled(&self) -> Result<bool> {
    Ok(true)
  }

  fn is_always_on_top(&self) -> Result<bool> {
    self.window(|w| w.is_always_on_top())
  }

  fn title(&self) -> Result<String> {
    self.window(|w| w.title())
  }

  fn current_monitor(&self) -> Result<Option<Monitor>> {
    self.window(|w| w.current_monitor().map(monitor))
  }

  fn primary_monitor(&self) -> Result<Option<Monitor>> {
    self.window(|w| w.primary_monitor().map(monitor))
  }

  fn monitor_from_point(&self, x: f64, y: f64) -> Result<Option<Monitor>> {
    self.window(move |w| w.monitor_from_point(x, y).map(monitor))
  }

  fn available_monitors(&self) -> Result<Vec<Monitor>> {
    self.window(|w| w.available_monitors().map(monitor).collect())
  }

  #[cfg(target_os = "android")]
  fn window_handle(&self) -> std::result::Result<WindowHandle<'_>, HandleError> {
    Err(HandleError::NotSupported)
  }

  /// The activity tao recorded for the window's context.
  #[cfg(target_os = "android")]
  fn activity_name(&self) -> Result<String> {
    tao::platform::android::prelude::main_android_context()
      .map(|context| context.activity_name)
      .ok_or(Error::WindowNotFound)
  }

  #[cfg(target_os = "macos")]
  fn window_handle(&self) -> std::result::Result<WindowHandle<'_>, HandleError> {
    let ns_view = self
      .window(|w| w.ns_view() as usize)
      .map_err(|_| HandleError::Unavailable)?;
    let ns_view = NonNull::new(ns_view as *mut std::ffi::c_void).ok_or(HandleError::Unavailable)?;
    // SAFETY: the view lives as long as the window, which outlives its
    // dispatcher's use by Tauri.
    Ok(unsafe {
      WindowHandle::borrow_raw(RawWindowHandle::AppKit(AppKitWindowHandle::new(ns_view)))
    })
  }

  fn theme(&self) -> Result<Theme> {
    self.window(|w| tauri_theme(w.theme()))
  }

  fn center(&self) -> Result<()> {
    self.window(center)
  }

  fn request_user_attention(&self, request_type: Option<UserAttentionType>) -> Result<()> {
    self.window(move |w| {
      w.request_user_attention(request_type.map(|request_type| match request_type {
        UserAttentionType::Critical => tao::window::UserAttentionType::Critical,
        UserAttentionType::Informational => tao::window::UserAttentionType::Informational,
      }))
    })
  }

  fn create_window<F: Fn(RawWindow) + Send + 'static>(
    &mut self,
    pending: PendingWindow<T, Self::Runtime>,
    after_window_creation: Option<F>,
  ) -> Result<DetachedWindow<T, Self::Runtime>> {
    self.context.create_window(pending, after_window_creation)
  }

  fn create_webview(
    &mut self,
    pending: PendingWebview<T, Self::Runtime>,
  ) -> Result<DetachedWebview<T, Self::Runtime>> {
    self.context.create_webview(self.window_id, pending)
  }

  fn set_resizable(&self, resizable: bool) -> Result<()> {
    self.window(move |w| w.set_resizable(resizable))
  }

  fn set_enabled(&self, _enabled: bool) -> Result<()> {
    Ok(())
  }

  fn set_maximizable(&self, maximizable: bool) -> Result<()> {
    self.window(move |w| w.set_maximizable(maximizable))
  }

  fn set_minimizable(&self, minimizable: bool) -> Result<()> {
    self.window(move |w| w.set_minimizable(minimizable))
  }

  fn set_closable(&self, closable: bool) -> Result<()> {
    self.window(move |w| w.set_closable(closable))
  }

  fn set_title<S: Into<String>>(&self, title: S) -> Result<()> {
    let title = title.into();
    self.window(move |w| w.set_title(&title))
  }

  fn maximize(&self) -> Result<()> {
    self.window(|w| w.set_maximized(true))
  }

  fn unmaximize(&self) -> Result<()> {
    self.window(|w| w.set_maximized(false))
  }

  fn minimize(&self) -> Result<()> {
    self.window(|w| w.set_minimized(true))
  }

  fn unminimize(&self) -> Result<()> {
    self.window(|w| w.set_minimized(false))
  }

  fn show(&self) -> Result<()> {
    self.window(|w| w.set_visible(true))
  }

  fn hide(&self) -> Result<()> {
    self.window(|w| w.set_visible(false))
  }

  fn close(&self) -> Result<()> {
    self.context.send(Message::CloseWindow(self.window_id))
  }

  fn destroy(&self) -> Result<()> {
    self.context.send(Message::DestroyWindow(self.window_id))
  }

  fn set_decorations(&self, decorations: bool) -> Result<()> {
    self.window(move |w| w.set_decorations(decorations))
  }

  fn set_shadow(&self, enable: bool) -> Result<()> {
    #[cfg(target_os = "macos")]
    return self.window(move |w| w.set_has_shadow(enable));
    #[cfg(target_os = "android")]
    {
      let _ = enable;
      Ok(())
    }
  }

  fn set_always_on_bottom(&self, always_on_bottom: bool) -> Result<()> {
    self.window(move |w| w.set_always_on_bottom(always_on_bottom))
  }

  fn set_always_on_top(&self, always_on_top: bool) -> Result<()> {
    self.window(move |w| w.set_always_on_top(always_on_top))
  }

  fn set_visible_on_all_workspaces(&self, visible_on_all_workspaces: bool) -> Result<()> {
    self.window(move |w| w.set_visible_on_all_workspaces(visible_on_all_workspaces))
  }

  fn set_background_color(&self, color: Option<Color>) -> Result<()> {
    self.window(move |w| w.set_background_color(color.map(Into::into)))
  }

  fn set_content_protected(&self, protected: bool) -> Result<()> {
    self.window(move |w| w.set_content_protection(protected))
  }

  fn set_size(&self, size: Size) -> Result<()> {
    self.window(move |w| w.set_inner_size(size))
  }

  fn set_min_size(&self, size: Option<Size>) -> Result<()> {
    self.window(move |w| w.set_min_inner_size(size))
  }

  fn set_max_size(&self, size: Option<Size>) -> Result<()> {
    self.window(move |w| w.set_max_inner_size(size))
  }

  fn set_size_constraints(&self, _constraints: WindowSizeConstraints) -> Result<()> {
    Ok(())
  }

  fn set_position(&self, position: Position) -> Result<()> {
    self.window(move |w| w.set_outer_position(position))
  }

  fn set_fullscreen(&self, fullscreen: bool) -> Result<()> {
    self.window(move |w| w.set_fullscreen(fullscreen.then_some(Fullscreen::Borderless(None))))
  }

  fn set_fullscreen_on_monitor(&self, _position: PhysicalPosition<f64>) -> Result<()> {
    self.set_fullscreen(true)
  }

  #[cfg(target_os = "macos")]
  fn set_simple_fullscreen(&self, enable: bool) -> Result<()> {
    self.window(move |w| {
      w.set_simple_fullscreen(enable);
    })
  }

  fn set_focus(&self) -> Result<()> {
    self.window(|w| w.set_focus())
  }

  fn set_focusable(&self, focusable: bool) -> Result<()> {
    self.window(move |w| w.set_focusable(focusable))
  }

  fn set_icon(&self, _icon: Icon) -> Result<()> {
    Ok(())
  }

  fn set_skip_taskbar(&self, _skip: bool) -> Result<()> {
    Ok(())
  }

  fn set_cursor_grab(&self, grab: bool) -> Result<()> {
    self.window(move |w| {
      let _ = w.set_cursor_grab(grab);
    })
  }

  fn set_cursor_visible(&self, visible: bool) -> Result<()> {
    self.window(move |w| w.set_cursor_visible(visible))
  }

  fn set_cursor_icon(&self, _icon: CursorIcon) -> Result<()> {
    Ok(())
  }

  fn set_cursor_position<Pos: Into<Position>>(&self, position: Pos) -> Result<()> {
    let position = position.into();
    self.window(move |w| {
      let _ = w.set_cursor_position(position);
    })
  }

  fn set_ignore_cursor_events(&self, ignore: bool) -> Result<()> {
    self.window(move |w| {
      let _ = w.set_ignore_cursor_events(ignore);
    })
  }

  fn start_dragging(&self) -> Result<()> {
    // The press went to a Gecko view and the request arrives later over IPC,
    // when NSApp's current event (which tao's drag_window uses) is no longer
    // the mouse-down, so drag from the press the view recorded.
    self.window(|w| {
      #[cfg(target_os = "macos")]
      if crate::engine::start_window_drag(w.ns_window()) {
        return;
      }
      let _ = w.drag_window();
    })
  }

  fn start_resize_dragging(&self, _direction: ResizeDirection) -> Result<()> {
    Ok(())
  }

  fn set_badge_count(&self, _count: Option<i64>, _desktop_filename: Option<String>) -> Result<()> {
    Ok(())
  }

  fn set_badge_label(&self, _label: Option<String>) -> Result<()> {
    Ok(())
  }

  fn set_overlay_icon(&self, _icon: Option<Icon>) -> Result<()> {
    Ok(())
  }

  fn set_progress_bar(&self, _progress_state: ProgressBarState) -> Result<()> {
    Ok(())
  }

  fn set_title_bar_style(&self, style: TitleBarStyle) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
      let (transparent, fullsize) = title_bar_flags(style);
      self.window(move |w| {
        w.set_titlebar_transparent(transparent);
        w.set_fullsize_content_view(fullsize);
      })
    }
    #[cfg(target_os = "android")]
    {
      let _ = style;
      Ok(())
    }
  }

  fn set_traffic_light_position(&self, position: Position) -> Result<()> {
    #[cfg(target_os = "macos")]
    return self.window(move |w| w.set_traffic_light_inset(position));
    #[cfg(target_os = "android")]
    {
      let _ = position;
      Ok(())
    }
  }

  fn set_theme(&self, theme: Option<Theme>) -> Result<()> {
    self.window(move |w| w.set_theme(tao_theme(theme)))
  }
}

/// The (transparent title bar, full-size content view) pair for a title bar
/// style. Unlike tauri-runtime-wry, `Visible` has no full-size content view:
/// Wry keeps one only to stop WKWebView's devtools pushing the page out, and
/// here the Gecko container fills the content view, so it would sit under the
/// opaque title bar.
#[cfg(target_os = "macos")]
fn title_bar_flags(style: TitleBarStyle) -> (bool, bool) {
  match style {
    TitleBarStyle::Transparent => (true, false),
    TitleBarStyle::Overlay => (true, true),
    _ => (false, false),
  }
}
