/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Tauri injects the IPC bridge into every webview and frame, including ones no capability
//! targets (tauri-apps/tauri#16653). The browser panel's `sidebar-webview-<uuid>` webviews are
//! kept from native permissions only because no capability matches their label, so every way a
//! capability could reach a webview other than `main` must fail here.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

const ALLOWED_WEBVIEWS: &[&str] = &["main"];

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
