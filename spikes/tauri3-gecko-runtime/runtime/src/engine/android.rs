/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Android: GeckoView sessions, driven through the `GeckoBridge` Java class
//! (`android/src/main/java/net/thunderbird/geckoruntime/GeckoBridge.java`).
//!
//! Two threads meet here. The runtime's main thread is tao's event loop, a
//! Rust thread; GeckoView lives on Android's UI thread. Calls from the runtime
//! go to `GeckoBridge`'s static methods, which post them to the UI thread.
//! What Gecko reports arrives on the UI thread through the `native` methods
//! below, which post it to the event loop. Host requests and navigation
//! checks are answered later, by id.
//!
//! The bridge's class is looked up once, on the UI thread, when the activity
//! starts ([`setup`]): a native thread's `FindClass` only sees system classes.

use std::{
  borrow::Cow,
  ffi::c_void,
  sync::{
    Mutex, OnceLock,
    atomic::{AtomicU32, Ordering},
  },
};

use http::Response;
use jni::{
  JNIEnv, JavaVM,
  objects::{GlobalRef, JByteArray, JClass, JObject, JObjectArray, JString, JValue},
  sys::{jboolean, jlong},
};

use super::Frame;

/// Work to run on the event loop.
pub type Task = Box<dyn FnOnce() + Send>;

/// Work to run on the UI thread, given the JNI env, the activity and the
/// (always null) system WebView, as `run_on_android_context` takes it.
pub type UiTask = Box<dyn FnOnce(&mut JNIEnv, &JObject, &JObject) + Send>;

struct Bridge {
  vm: JavaVM,
  class: GlobalRef,
  activity: Mutex<GlobalRef>,
}

static BRIDGE: OnceLock<Bridge> = OnceLock::new();
static POST_TO_MAIN: OnceLock<Box<dyn Fn(Task) + Send + Sync>> = OnceLock::new();

const BRIDGE_CLASS: &str = "net/thunderbird/geckoruntime/GeckoBridge";

/// Called on the UI thread from tao's `onCreate`, before the app's `main`
/// starts; see [`crate::android_binding`].
///
/// # Safety
///
/// Called by tao with a live env for the UI thread.
pub unsafe fn setup(
  _package: &str,
  mut env: JNIEnv,
  _looper: &tao::platform::android::prelude::ndk::looper::ThreadLooper,
  activity: GlobalRef,
) {
  store_density(&mut env, &activity);
  if let Some(bridge) = BRIDGE.get() {
    // A new activity after the old one went away: the runtime and its
    // sessions carry on, shown in the new one.
    *bridge.activity.lock().unwrap() = activity;
    return;
  }
  let class = env
    .find_class(BRIDGE_CLASS)
    .expect("the app includes the Gecko runtime's Java bridge");
  let class = env.new_global_ref(class).expect("a global ref to the bridge");
  let vm = env.get_java_vm().expect("the Java VM");
  let _ = BRIDGE.set(Bridge {
    vm,
    class,
    activity: Mutex::new(activity),
  });
}

/// The display density (`DisplayMetrics.density`, physical pixels per logical
/// point) as f32 bits, read from each new activity.
static DENSITY: AtomicU32 = AtomicU32::new(0);

fn store_density(env: &mut JNIEnv, activity: &GlobalRef) {
  let density = (|| {
    let resources = env
      .call_method(activity, "getResources", "()Landroid/content/res/Resources;", &[])?
      .l()?;
    let metrics = env
      .call_method(&resources, "getDisplayMetrics", "()Landroid/util/DisplayMetrics;", &[])?
      .l()?;
    env.get_field(&metrics, "density", "F")?.f()
  })();
  match density {
    Ok(density) => DENSITY.store(density.to_bits(), Ordering::Relaxed),
    Err(error) => log::error!("gecko: couldn't read the display density: {error}"),
  }
}

/// Physical pixels per logical point, which tao doesn't know on Android.
pub(crate) fn density() -> f64 {
  match DENSITY.load(Ordering::Relaxed) {
    0 => 1.0,
    bits => f64::from(f32::from_bits(bits)),
  }
}

/// Lets the engine post its reports to the event loop. Set by the runtime
/// before it opens any session.
pub(crate) fn set_main_thread_poster(post: impl Fn(Task) + Send + Sync + 'static) {
  let _ = POST_TO_MAIN.set(Box::new(post));
}

/// Run `work` on the main thread (the event loop), later.
pub(super) fn on_main_thread(work: impl FnOnce() + Send + 'static) {
  let post = POST_TO_MAIN
    .get()
    .expect("the runtime sets the poster before opening sessions");
  post(Box::new(work));
}

fn bridge() -> &'static Bridge {
  BRIDGE
    .get()
    .expect("the activity started before the runtime")
}

/// Calls the static `GeckoBridge` method `name`, logging a failure (a JNI
/// error here is a bug in the bridge, not something to recover from).
fn call<'local>(
  env: &mut JNIEnv<'local>,
  name: &str,
  signature: &str,
  args: &[JValue],
) -> Option<jni::objects::JValueOwned<'local>> {
  let class: &JClass = bridge().class.as_obj().into();
  match env.call_static_method(class, name, signature, args) {
    Ok(value) => Some(value),
    Err(error) => {
      let _ = env.exception_describe();
      let _ = env.exception_clear();
      log::error!("gecko: GeckoBridge.{name} failed: {error}");
      None
    }
  }
}

/// Runs `f` with an env for this thread, attaching it if needed, in a local
/// frame of its own. A thread attached from native code never returns to Java,
/// so without the frame every local reference `f` makes (strings, arrays,
/// response bodies) would stay alive until the thread exits.
fn with_env<R>(f: impl FnOnce(&mut JNIEnv) -> R) -> R {
  let mut env = bridge()
    .vm
    .attach_current_thread_as_daemon()
    .expect("attach to the Java VM");
  env
    .with_local_frame(16, |env| Ok::<_, jni::errors::Error>(f(env)))
    .expect("a JNI local frame")
}

fn string<'local>(env: &mut JNIEnv<'local>, value: &str) -> JString<'local> {
  env.new_string(value).expect("a Java string")
}

fn strings<'local>(env: &mut JNIEnv<'local>, values: &[&str]) -> JObjectArray<'local> {
  let array = env
    .new_object_array(values.len() as i32, "java/lang/String", JObject::null())
    .expect("a String[]");
  for (index, value) in values.iter().enumerate() {
    let value = string(env, value);
    env
      .set_object_array_element(&array, index as i32, value)
      .expect("set a String[] element");
  }
  array
}

fn read_string(env: &mut JNIEnv, value: &JString) -> String {
  if value.is_null() {
    return String::new();
  }
  env
    .get_string(value)
    .map(|value| value.into())
    .unwrap_or_default()
}

fn read_strings(env: &mut JNIEnv, values: &JObjectArray) -> Vec<String> {
  let length = env.get_array_length(values).unwrap_or(0);
  (0..length)
    .map(|index| {
      let value = env
        .get_object_array_element(values, index)
        .map(JString::from)
        .unwrap_or_default();
      read_string(env, &value)
    })
    .collect()
}

/// Hand the app's hosts to Gecko. Its runtime starts with the first session.
pub(super) fn init(_identifier: &str, hosts: &[String]) {
  log::info!("gecko: hosts {}", hosts.join(","));
  with_env(|env| {
    let hosts = strings(env, &hosts.iter().map(String::as_str).collect::<Vec<_>>());
    call(env, "init", "([Ljava/lang/String;)V", &[(&hosts).into()]);
  });
}

/// # Safety
///
/// Nothing to uphold on Android; `unsafe` matches the macOS backend.
pub(super) unsafe fn open(_window: *mut c_void, url: &str, web: bool, scripts_json: &str) -> usize {
  with_env(|env| {
    let url = string(env, url);
    let scripts = string(env, scripts_json);
    call(
      env,
      "open",
      "(ZLjava/lang/String;Ljava/lang/String;)J",
      &[JValue::Bool(jboolean::from(web)), (&url).into(), (&scripts).into()],
    )
    .and_then(|value| value.j().ok())
    .unwrap_or(0) as usize
  })
}

/// Answer a host request; `None` fails it. Callable from any thread.
pub(super) fn reply(request_id: &str, response: Option<Response<Cow<'static, [u8]>>>) {
  with_env(|env| {
    let request_id = string(env, request_id);
    let (status, headers, body) = match &response {
      Some(response) => (
        i32::from(response.status().as_u16()),
        super::response_headers(response),
        response.body().as_ref(),
      ),
      None => (0, Vec::new(), &[][..]),
    };
    let names = strings(env, &headers.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>());
    let values = strings(env, &headers.iter().map(|(_, value)| value.as_str()).collect::<Vec<_>>());
    let body = env.byte_array_from_slice(body).expect("a byte[]");
    call(
      env,
      "hostReply",
      "(Ljava/lang/String;I[Ljava/lang/String;[Ljava/lang/String;[B)V",
      &[
        (&request_id).into(),
        JValue::Int(status),
        (&names).into(),
        (&values).into(),
        (&body).into(),
      ],
    );
  });
}

/// Run `task` on the UI thread with the activity.
pub(crate) fn run_on_ui(task: UiTask) {
  let task: Box<UiTask> = Box::new(task);
  let pointer = Box::into_raw(task) as jlong;
  with_env(|env| {
    call(env, "runOnUi", "(J)V", &[JValue::Long(pointer)]);
  });
}

pub(super) fn set_labels(_open_in_new_tab: &str, _copy_link: &str, _dialog: &[(String, String)]) {}

fn call_handle(name: &str, handle: usize) {
  with_env(|env| {
    call(env, name, "(J)V", &[JValue::Long(handle as jlong)]);
  });
}

fn call_handle_string(name: &str, handle: usize, value: &str) {
  with_env(|env| {
    let value = string(env, value);
    call(
      env,
      name,
      "(JLjava/lang/String;)V",
      &[JValue::Long(handle as jlong), (&value).into()],
    );
  });
}

pub(super) fn set_scripts(handle: usize, scripts_json: &str) {
  call_handle_string("setScripts", handle, scripts_json);
}

pub(super) fn eval(handle: usize, script: &str) {
  call_handle_string("eval", handle, script);
}

pub(super) fn load(handle: usize, url: &str) {
  call_handle_string("load", handle, url);
}

pub(super) fn set_frame(handle: usize, frame: Frame) {
  with_env(|env| {
    call(
      env,
      "setFrame",
      "(JDDDD)V",
      &[
        JValue::Long(handle as jlong),
        JValue::Double(frame.x),
        JValue::Double(frame.y),
        JValue::Double(frame.width),
        JValue::Double(frame.height),
      ],
    );
  });
}

pub(super) fn set_hidden(handle: usize, hidden: bool) {
  with_env(|env| {
    call(
      env,
      "setHidden",
      "(JZ)V",
      &[JValue::Long(handle as jlong), JValue::Bool(jboolean::from(hidden))],
    );
  });
}

pub(super) fn go_back(handle: usize) {
  call_handle("goBack", handle);
}

pub(super) fn go_forward(handle: usize) {
  call_handle("goForward", handle);
}

pub(super) fn reload(handle: usize) {
  call_handle("reload", handle);
}

pub(super) fn stop(handle: usize) {
  call_handle("stop", handle);
}

pub(super) fn close(handle: usize) {
  call_handle("close", handle);
}

/// `GeckoBridge`'s native methods, called on the UI thread.
mod native {
  use super::*;

  #[unsafe(no_mangle)]
  pub extern "system" fn Java_net_thunderbird_geckoruntime_GeckoBridge_onEvent(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    kind: JString,
    value: JString,
  ) {
    let kind = read_string(&mut env, &kind);
    let value = read_string(&mut env, &value);
    on_main_thread(move || crate::engine::handle_event(handle as usize, &kind, &value));
  }

  #[unsafe(no_mangle)]
  pub extern "system" fn Java_net_thunderbird_geckoruntime_GeckoBridge_onMessage(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    body: JString,
    url: JString,
  ) {
    let body = read_string(&mut env, &body);
    let url = read_string(&mut env, &url);
    on_main_thread(move || crate::engine::handle_message(handle as usize, body, &url));
  }

  #[unsafe(no_mangle)]
  pub extern "system" fn Java_net_thunderbird_geckoruntime_GeckoBridge_onNavigation(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    request_id: jlong,
    url: JString,
  ) {
    let url = read_string(&mut env, &url);
    on_main_thread(move || {
      let allow = crate::engine::handle_navigation(handle as usize, &url);
      with_env(|env| {
        call(
          env,
          "navigationReply",
          "(JZ)V",
          &[JValue::Long(request_id), JValue::Bool(jboolean::from(allow))],
        );
      });
    });
  }

  #[unsafe(no_mangle)]
  pub extern "system" fn Java_net_thunderbird_geckoruntime_GeckoBridge_onHostRequest(
    mut env: JNIEnv,
    _: JClass,
    handle: jlong,
    request_id: JString,
    url: JString,
    method: JString,
    header_names: JObjectArray,
    header_values: JObjectArray,
    body: JByteArray,
  ) {
    let request_id = read_string(&mut env, &request_id);
    let url = read_string(&mut env, &url);
    let method = read_string(&mut env, &method);
    let headers = read_strings(&mut env, &header_names)
      .into_iter()
      .zip(read_strings(&mut env, &header_values))
      .collect();
    let body = if body.is_null() {
      Vec::new()
    } else {
      env.convert_byte_array(&body).unwrap_or_default()
    };
    on_main_thread(move || {
      crate::engine::handle_host_request(handle as usize, request_id, &url, &method, headers, body)
    });
  }

  #[unsafe(no_mangle)]
  pub extern "system" fn Java_net_thunderbird_geckoruntime_GeckoBridge_runTask(
    mut env: JNIEnv,
    _: JClass,
    pointer: jlong,
  ) {
    // SAFETY: `pointer` is the Box `run_on_ui` leaked, and Java runs each
    // task once.
    let task = unsafe { Box::from_raw(pointer as *mut UiTask) };
    let activity = bridge().activity.lock().unwrap().clone();
    task(&mut env, activity.as_obj(), &JObject::null());
  }
}
