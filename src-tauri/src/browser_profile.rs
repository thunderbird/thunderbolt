/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Per-chat browser profiles: one persistent cookie, storage and cache store for every tab of a chat.
//!
//! macOS keys a `WKWebsiteDataStore` on an identifier derived from the profile name (macOS 14+; older
//! releases keep one private in-memory session). Windows and Linux give each profile its own data
//! directory under the app's local data directory, which removal deletes.

use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Manager, State, Webview};

use crate::browser::BrowserRegistry;

/// Profiles a tab opened without a chat falls into.
pub(crate) const DEFAULT_PROFILE: &str = "default";

/// Profile names are chat ids; they become directory names, so keep them to a safe alphabet.
pub(crate) fn valid_profile(profile: &str) -> bool {
    !profile.is_empty()
        && profile.len() <= 64
        && profile
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn profiles_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("browser-profiles"))
}

/// Stable 16-byte `WKWebsiteDataStore` identifier for a profile.
#[cfg(target_os = "macos")]
fn data_store_id(profile: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(profile.as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

/// Persistent identified data stores arrived in macOS 14.
#[cfg(target_os = "macos")]
pub(crate) fn persistent_profiles_supported() -> bool {
    use objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};
    NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion {
        majorVersion: 14,
        minorVersion: 0,
        patchVersion: 0,
    })
}

/// Points a new tab at its chat's profile.
#[cfg(target_os = "macos")]
pub(crate) fn apply_profile(
    _app: &AppHandle,
    builder: WebviewBuilder<tauri::Wry>,
    profile: &str,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    Ok(if persistent_profiles_supported() {
        builder.data_store_identifier(data_store_id(profile))
    } else {
        builder.incognito(true)
    })
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(crate) fn apply_profile(
    app: &AppHandle,
    builder: WebviewBuilder<tauri::Wry>,
    profile: &str,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    Ok(builder.data_directory(profiles_root(app)?.join(profile)))
}

/// Deletes one profile's stored data, or every profile's when `profile` is `None`.
#[cfg(target_os = "macos")]
async fn remove_data(app: &AppHandle, profile: Option<&str>) -> Result<(), String> {
    if !persistent_profiles_supported() {
        return Ok(());
    }
    let wanted = profile.map(data_store_id);
    let existing = app
        .fetch_data_store_identifiers()
        .await
        .map_err(|error| error.to_string())?;
    for id in existing
        .into_iter()
        .filter(|id| wanted.is_none_or(|wanted| wanted == *id))
    {
        // A closing WKWebView can keep its store busy for a moment.
        let mut attempt = 0;
        loop {
            match app.remove_data_store(id).await {
                Ok(()) => break,
                Err(error) if attempt >= 5 => return Err(error.to_string()),
                Err(_) => {
                    attempt += 1;
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
            }
        }
    }
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
async fn remove_data(app: &AppHandle, profile: Option<&str>) -> Result<(), String> {
    let root = profiles_root(app)?;
    let target = match profile {
        Some(profile) => root.join(profile),
        None => root,
    };
    // Windows keeps WebView2 files locked until its process exits after the tab closes.
    let mut attempt = 0;
    loop {
        match tokio::fs::remove_dir_all(&target).await {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) if attempt >= 10 => return Err(error.to_string()),
            Err(_) => {
                attempt += 1;
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            }
        }
    }
}

fn authorize_main(caller: &Webview) -> Result<(), String> {
    if caller.label() != "main" || caller.window().label() != "main" {
        return Err("Browser profiles are restricted to the main app webview".into());
    }
    Ok(())
}

/// Closes the chat's tabs, then deletes its cookies, storage and cache.
#[tauri::command]
pub async fn browser_clear_profile(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    profile: String,
) -> Result<(), String> {
    authorize_main(&webview)?;
    if !valid_profile(&profile) {
        return Err("Invalid browser profile".into());
    }
    crate::browser::close_profile_tabs(&webview, &registry, Some(&profile)).await?;
    remove_data(webview.app_handle(), Some(&profile)).await
}

/// Closes every tab, then deletes every chat's profile (sign-out, revocation, account deletion).
#[tauri::command]
pub async fn browser_clear_all_profiles(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
) -> Result<(), String> {
    authorize_main(&webview)?;
    crate::browser::close_profile_tabs(&webview, &registry, None).await?;
    remove_data(webview.app_handle(), None).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_chat_ids_and_rejects_path_tricks() {
        assert!(valid_profile("0b9c1f3e-6d1a-4f6b-9a77-2f0c8f0f6a11"));
        assert!(valid_profile(DEFAULT_PROFILE));
        assert!(!valid_profile(""));
        assert!(!valid_profile(".."));
        assert!(!valid_profile("a/b"));
        assert!(!valid_profile(&"a".repeat(65)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn data_store_ids_are_stable_and_distinct_per_profile() {
        assert_eq!(data_store_id("chat-a"), data_store_id("chat-a"));
        assert_ne!(data_store_id("chat-a"), data_store_id("chat-b"));
    }
}
