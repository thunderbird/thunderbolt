/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Keeps the browser panel's previews away from native permissions.
//!
//! Clicking a chat link on desktop opens the page in a preview: a second native webview inside
//! the `main` window, labelled `sidebar-webview-<uuid>` (src/content-view/use-sidebar-webview.ts).
//! It loads arbitrary third-party sites.
//!
//! Tauri injects its IPC bridge (`window.__TAURI_INTERNALS__.invoke`) into every webview,
//! including ones no capability targets, and on some platforms into their frames too
//! (tauri-apps/tauri#16653, open; on macOS a cross-origin frame in a preview gets none). So a
//! page in a preview can always send a command such as `plugin:fs|read_file` to Rust. Three
//! layers refuse it:
//!
//! 1. **Label.** Tauri's ACL grants a capability only to the webviews it names. Every capability
//!    names `main`, the chat UI, alone, so a preview matches none.
//! 2. **Origin.** A capability with no `remote` block applies to local app origins only, so even
//!    `main` is refused on a third-party page (`main_is_refused_app_commands_from_a_remote_page`
//!    in src/app_commands.rs).
//! 3. **Navigation.** `navigation_guard.rs` keeps previews off the app's own origins, so a
//!    preview never sits on an origin the ACL treats as local.
//!
//! A slip in one layer is covered by the others: `webviews: ["*"]` alone would still leave a
//! remote site refused on origin. These tests keep the first two from slipping at all, so the
//! guard is never the last line. Losing both hands every permission `main` holds (fs, http,
//! store, the app's own commands) to whatever site a preview has loaded. Screenpipe shipped that:
//! its main capability carried `remote.urls: ["https://*"]` and reached its in-app browser
//! (screenpipe/screenpipe#7419).
//!
//! The tests below fail on each way a capability could widen past those layers:
//!
//! - a `webviews` glob such as `*` or `sidebar-*`, which matches the preview's label;
//! - a `windows` key, which grants every webview in a matching window. Previews live inside the
//!   `main` window, so `windows: ["main"]` reaches them even though it looks as narrow as before;
//! - a `remote` block, which extends a capability from local app origins to the sites it lists;
//! - an inline capability in a `tauri*.conf.json`, a second definition site the file checks
//!   would not read;
//! - an `add_capability` call, which adds a capability at runtime that no config file shows;
//! - a non-JSON file under `capabilities/`. Tauri loads `.toml` (and `.json5`) there too, but
//!   these tests parse only JSON.
//!
//! Frames inside `main` count as `main` for the ACL, so this does not cover iframes; that is a
//! separate boundary.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

const ALLOWED_WEBVIEWS: &[&str] = &["main", RESIZE_GRIP];

/// The browser resize grip is a bundled page in its own child webview (src/browser_resize.rs).
/// It loads no third-party content, and its one command only relays bounded drag gestures.
const RESIZE_GRIP: &str = "browser-resize-handle";
const RESIZE_GRIP_PERMISSIONS: &[&str] = &["allow-browser-resize-drag"];

fn manifest_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// Every file under `dir`, recursively, matching how Tauri globs `capabilities/**/*`.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("read {}: {error}", dir.display()))
        .map(|entry| entry.unwrap().path())
        .flat_map(|path| {
            if path.is_dir() {
                files_under(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

fn read_json(path: &Path) -> Value {
    let text = fs::read_to_string(path).unwrap();
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

#[test]
fn capability_files_are_all_json() {
    // Tauri also loads `.toml` (and `.json5` behind a feature). Only JSON is checked below,
    // so any other file would escape the policy.
    for path in files_under(&manifest_dir().join("capabilities")) {
        assert_eq!(
            path.extension().and_then(|ext| ext.to_str()),
            Some("json"),
            "{} is not a .json capability file",
            path.display()
        );
    }
}

#[test]
fn every_capability_targets_only_the_main_webview() {
    let paths = files_under(&manifest_dir().join("capabilities"));
    assert!(!paths.is_empty());
    for path in paths {
        let capability = read_json(&path);
        let name = path.display();
        // A remote block grants these permissions to whatever site a webview loads. Tauri also
        // treats its configured devUrl as local, so production must not grant them to a separate
        // service listening on the dev port.
        assert!(
            capability.get("remote").is_none(),
            "{name} has a remote block"
        );
        // `windows` grants every webview in a matching window, previews included.
        assert!(
            capability.get("windows").is_none(),
            "{name} has a windows key"
        );
        let webviews = capability["webviews"]
            .as_array()
            .unwrap_or_else(|| panic!("{name} must list its webviews"));
        assert!(!webviews.is_empty(), "{name} lists no webviews");
        for label in webviews {
            // Exact labels only: a glob such as `*` or `sidebar-*` would match the previews.
            assert!(
                label
                    .as_str()
                    .is_some_and(|label| ALLOWED_WEBVIEWS.contains(&label)),
                "{name} targets webview {label}; only {ALLOWED_WEBVIEWS:?} may hold capabilities"
            );
            // Anything beyond `main` may hold only what that webview needs.
            if label.as_str() != Some("main") {
                let permissions: Vec<&str> = capability["permissions"]
                    .as_array()
                    .unwrap_or_else(|| panic!("{name} must list its permissions"))
                    .iter()
                    .map(|permission| permission.as_str().unwrap_or("<non-string>"))
                    .collect();
                assert_eq!(
                    permissions, RESIZE_GRIP_PERMISSIONS,
                    "{name} gives the resize grip more than its drag command"
                );
                assert_eq!(webviews.len(), 1, "{name} shares the grip's capability");
            }
        }
    }
}

#[test]
fn tauri_configs_declare_no_inline_capabilities() {
    let configs: Vec<PathBuf> = fs::read_dir(manifest_dir())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("tauri") && name.ends_with(".conf.json"))
        })
        .collect();
    assert!(configs.iter().any(|path| path.ends_with("tauri.conf.json")));
    for path in configs {
        let config = read_json(&path);
        let Some(capabilities) = config.pointer("/app/security/capabilities") else {
            continue;
        };
        // A string selects a capability file, which the tests above check. An object is an
        // inline capability that bypasses them.
        for entry in capabilities.as_array().unwrap() {
            assert!(
                entry.is_string(),
                "{} declares an inline capability: {entry}",
                path.display()
            );
        }
    }
}

#[test]
fn no_rust_source_adds_a_capability_at_runtime() {
    for root in ["src", "plugins"] {
        for path in files_under(&manifest_dir().join(root)) {
            if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                continue;
            }
            let source = fs::read_to_string(&path).unwrap();
            assert!(
                !source.contains("add_capability"),
                "{} calls add_capability; runtime capabilities bypass this policy",
                path.display()
            );
        }
    }
}
