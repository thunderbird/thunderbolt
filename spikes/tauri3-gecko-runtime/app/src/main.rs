/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! The prototype's three milestones: the page loads from the app's own
//! scheme, `ping` makes one invoke round trip, and `greeting` is one event
//! from Rust reaching JS.

use tauri::{Emitter, webview::PageLoadEvent};

#[tauri::command]
fn ping(value: String) -> String {
  format!("pong: {value}")
}

fn main() {
  env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
  tauri::Builder::default()
    .runtime(tauri_runtime_gecko::Gecko::default())
    .invoke_handler(tauri::generate_handler![ping])
    .on_page_load(|webview, payload| {
      if payload.event() == PageLoadEvent::Finished {
        let _ = webview.emit("greeting", "hello from Rust");
      }
    })
    .run(tauri::generate_context!())
    .expect("error while running the Gecko prototype");
}
