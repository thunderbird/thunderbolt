/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! A frame inside `main` (a Mini App, or a frame it loads) must not get `main`'s capability.
//!
//! On Android, wry injects Tauri's IPC scripts into every frame, so any frame can call
//! `invoke`. Since wry 0.57.2 it reports a frame's own origin as the request URL (the
//! `Cargo.toml` floor keeps it there), so Tauri judges the call as remote and the ACL refuses
//! it: `capabilities/default.json` grants `main` its commands for the app's own origin only.
//! These tests pin the ACL half. They use the origins wry sends: a frame's own origin, and
//! `about:blank` for an opaque (sandboxed) one.

use crate::app_commands::tests::{app, respond, LOCAL_URL};
use crate::app_commands::APP_COMMANDS;
use tauri::ipc::InvokeResponse;
use tauri::{WebviewUrl, WebviewWindowBuilder};

/// Commands `main` holds whose side effects a frame must not reach: opening URLs in the
/// system browser, native HTTP outside CORS, file writes, exit and restart, the store, and
/// window and webview creation.
const PLUGIN_COMMANDS: &[&str] = &[
    "plugin:opener|open_url",
    "plugin:http|fetch",
    // Tauri 3's fs plugin writes text through `write_file` too; `write_text_file` is gone.
    "plugin:fs|write_file",
    "plugin:process|exit",
    "plugin:process|restart",
    "plugin:store|load",
    "plugin:store|set",
    "plugin:window|create",
    "plugin:webview|create_webview",
    "plugin:webview|create_webview_window",
];

/// Origins a frame in `main` can send from: a Mini App, a local server like the one in the
/// advisory's reproduction, and an opaque origin.
const FRAME_ORIGINS: &[&str] = &[
    "https://mini-app.example/",
    "http://127.0.0.1:8080/frame.html",
    "about:blank",
];

/// Whether the ACL refused the call, as opposed to the call reaching a handler. The mock app
/// registers no plugins, so a permitted plugin call fails later with "not found".
fn refused_by_acl(response: &InvokeResponse) -> bool {
    match response {
        InvokeResponse::Ok(_) => false,
        InvokeResponse::Err(error) => {
            let message = error.0.as_str().unwrap_or_default();
            message.contains("not allowed") || message.contains("explicitly denied")
        }
    }
}

fn every_command() -> impl Iterator<Item = &'static str> {
    APP_COMMANDS.iter().chain(PLUGIN_COMMANDS).copied()
}

#[test]
fn main_may_call_these_commands_from_the_app() {
    let app = app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    for cmd in every_command() {
        assert!(
            !refused_by_acl(&respond(main.as_ref(), cmd, LOCAL_URL)),
            "{cmd} must be granted to main, or this test proves nothing about it"
        );
    }
}

#[test]
fn frames_in_main_are_refused_every_command() {
    let app = app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    for origin in FRAME_ORIGINS {
        for cmd in every_command() {
            assert!(
                refused_by_acl(&respond(main.as_ref(), cmd, origin)),
                "{cmd} from {origin}"
            );
        }
    }
}
