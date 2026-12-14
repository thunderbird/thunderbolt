/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Spike (spikes/tauri3-gecko-runtime): the preview pane's browser tabs as child
//! webviews built here rather than from JS, so each can take Tauri's per-webview
//! hooks and report its page to the frontend as `preview` events
//! (`src/content-view/gecko-events.ts`).
//!
//! Page loads, titles and new-tab requests come from Tauri's hooks and work on
//! any runtime. Location changes within a page, history, progress, security and
//! load errors have no Tauri event; the Gecko runtime reports them through
//! `tauri_runtime_gecko::on_page_status`, listened to from the first open.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder,
    WebviewUrl, Window,
};

const LABEL_PREFIX: &str = "preview-";

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// A DOM rect in the main webview's page, in CSS pixels.
#[derive(Deserialize, Clone, Copy)]
pub struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The text of the native link menu and page dialogs, translated by the
/// frontend. `dialog` is keyed as `gv_set_label` in
/// spikes/tauri3-gecko-runtime/runtime/glue/geckoview_glue.h documents.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(all(target_os = "macos", feature = "gecko")), allow(dead_code))]
pub struct Labels {
    open_in_new_tab: String,
    copy_link: String,
    dialog: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Navigation {
    Back,
    Forward,
    Reload,
    Stop,
}

#[derive(Serialize, Clone)]
struct PreviewEvent<'a> {
    id: u64,
    #[serde(rename = "type")]
    kind: &'a str,
    value: &'a str,
}

fn label_of(id: u64) -> String {
    format!("{LABEL_PREFIX}{id}")
}

fn id_of(label: &str) -> Option<u64> {
    label.strip_prefix(LABEL_PREFIX)?.parse().ok()
}

/// Sends a page report to the frontend; reports from other webviews are dropped.
fn emit(app: &AppHandle, label: &str, kind: &str, value: &str) {
    if let Some(id) = id_of(label) {
        let _ = app.emit_to("main", "preview", PreviewEvent { id, kind, value });
    }
}

fn webview(app: &AppHandle, id: u64) -> Result<Webview, String> {
    app.get_webview(&label_of(id))
        .ok_or_else(|| format!("no preview {id}"))
}

/// Sets the native texts and, once, forwards what the Gecko runtime reports
/// beyond Tauri's hooks.
#[cfg(all(target_os = "macos", feature = "gecko"))]
fn prepare(app: &AppHandle, labels: Labels) -> Result<(), String> {
    static LISTENING: std::sync::Once = std::sync::Once::new();
    LISTENING.call_once(|| {
        let handle = app.clone();
        tauri_runtime_gecko::on_page_status(move |label, kind, value| {
            emit(&handle, label, kind, value);
        });
    });
    let dialog = labels.dialog.into_iter().collect::<Vec<_>>();
    app.run_on_main_thread(move || {
        tauri_runtime_gecko::set_labels(&labels.open_in_new_tab, &labels.copy_link, &dialog);
    })
    .map_err(|error| error.to_string())
}

#[cfg(not(all(target_os = "macos", feature = "gecko")))]
fn prepare(_app: &AppHandle, _labels: Labels) -> Result<(), String> {
    Ok(())
}

/// Opens `url` in a new private webview over `frame` of the calling window and
/// returns its id. The page is untrusted: `navigation_guard` keeps it off the
/// app's own content, and no capability grants it a command.
#[tauri::command]
pub async fn preview_open(
    app: AppHandle,
    window: Window,
    url: Url,
    frame: Frame,
    labels: Labels,
) -> Result<u64, String> {
    prepare(&app, labels)?;
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let label = label_of(id);
    let on_load = app.clone();
    let on_title = app.clone();
    let on_new_window = app.clone();
    let new_window_label = label.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .incognito(true)
        .position(LogicalPosition::new(frame.x, frame.y))
        .size(LogicalSize::new(frame.width, frame.height))
        .on_page_load(move |webview, payload| {
            let kind = match payload.event() {
                PageLoadEvent::Started => "pagestart",
                PageLoadEvent::Finished => "pagestop",
            };
            emit(
                &on_load,
                webview.label(),
                "location",
                payload.url().as_str(),
            );
            emit(&on_load, webview.label(), kind, payload.url().as_str());
        })
        .on_document_title_changed(move |webview, title| {
            emit(&on_title, webview.label(), "title", &title);
        })
        .on_new_window(move |url, _features| {
            // The frontend opens it as a tab of its own.
            emit(&on_new_window, &new_window_label, "newtab", url.as_str());
            NewWindowResponse::Deny
        });
    window
        .add_child(builder)
        .map_err(|error| error.to_string())?;
    Ok(id)
}

#[tauri::command]
pub fn preview_set_frame(app: AppHandle, id: u64, frame: Frame) -> Result<(), String> {
    let webview = webview(&app, id)?;
    webview
        .set_position(LogicalPosition::new(frame.x, frame.y))
        .and_then(|()| webview.set_size(LogicalSize::new(frame.width, frame.height)))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn preview_load(app: AppHandle, id: u64, url: Url) -> Result<(), String> {
    webview(&app, id)?
        .navigate(url)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn preview_set_hidden(app: AppHandle, id: u64, hidden: bool) -> Result<(), String> {
    let webview = webview(&app, id)?;
    let result = if hidden {
        webview.hide()
    } else {
        webview.show()
    };
    result.map_err(|error| error.to_string())
}

#[tauri::command]
pub fn preview_navigate(app: AppHandle, id: u64, action: Navigation) -> Result<(), String> {
    let webview = webview(&app, id)?;
    let result = match action {
        Navigation::Back => webview.go_back(),
        Navigation::Forward => webview.go_forward(),
        Navigation::Reload => webview.reload(),
        Navigation::Stop => stop(&webview),
    };
    result.map_err(|error| error.to_string())
}

/// Tauri's webview has no stop call; Gecko's runtime webview does.
fn stop(webview: &Webview) -> tauri::Result<()> {
    webview.with_webview(|platform| {
        #[cfg(all(target_os = "macos", feature = "gecko"))]
        if let Some(gecko) = platform.downcast_ref::<tauri_runtime_gecko::Webview>() {
            gecko.stop();
        }
        #[cfg(not(all(target_os = "macos", feature = "gecko")))]
        let _ = platform;
    })
}

#[tauri::command]
pub fn preview_close(app: AppHandle, id: u64) -> Result<(), String> {
    webview(&app, id)?
        .close()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_round_trip_to_ids() {
        assert_eq!(id_of(&label_of(42)), Some(42));
    }

    #[test]
    fn other_webviews_have_no_preview_id() {
        assert_eq!(id_of("main"), None);
        assert_eq!(id_of("preview-"), None);
        assert_eq!(id_of("sidebar-webview-1"), None);
    }
}
