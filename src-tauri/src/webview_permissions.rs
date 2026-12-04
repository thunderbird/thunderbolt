/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! App-wide policy for webview permission requests (camera, microphone, geolocation, …).
//!
//! Without a handler, wry grants every WKWebView media-capture request silently on macOS
//! (`wry_web_view_ui_delegate.rs`, the `else { WKPermissionDecision::Grant }` branch), and
//! Thunderbolt holds the OS camera and microphone permissions — so any page opened in the
//! browser panel could record without a prompt.
//!
//! Outside `main`, camera and microphone get `Default`, which hands the request to the
//! engine's own prompt naming the requesting site: WebKit's on macOS
//! (`WKPermissionDecision::Prompt`), WebView2's on Windows. The user decides per site. On
//! Linux an unhandled request is denied with no prompt; external links there open in the
//! system browser, not the panel.
//!
//! The handler is registered on `tauri::Builder`, so it also covers webviews the frontend
//! creates from JavaScript (the browser panel). It only learns the webview label and the
//! permission kind: wry drops the requesting origin. That is why `main` is judged by its
//! top-level URL. Iframes inside `main` don't reach this check with their own origin;
//! the permissions policy covers them instead. Camera and microphone default to `'self'`,
//! so a cross-origin or opaque-origin frame (mini apps, which also set `allow=""`, and
//! sandboxed artifacts) is refused by the engine before any delegate is asked.

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Manager, Runtime, Url, Webview};

const MAIN_WEBVIEW_LABEL: &str = "main";

/// Origins the bundled frontend is served from: `tauri://localhost` on macOS, iOS and
/// Linux, `http(s)://tauri.localhost` on Windows and Android.
const BUNDLED_APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// Permissions that expose a device, the user's location or their data. Thunderbolt's own
/// frontend may hold them; other pages get camera and microphone only through the engine's
/// prompt, and the rest not at all.
const fn is_sensitive(kind: PermissionKind) -> bool {
    matches!(
        kind,
        PermissionKind::Microphone
            | PermissionKind::Camera
            | PermissionKind::DisplayCapture
            | PermissionKind::Geolocation
            | PermissionKind::Notifications
            | PermissionKind::ClipboardRead
            | PermissionKind::Midi
            | PermissionKind::Sensors
    )
}

/// Whether `url` is Thunderbolt's own frontend: the bundled origin, or the dev server
/// origin when one is configured (debug builds only).
fn is_app_origin(url: &Url, dev_url: Option<&Url>) -> bool {
    let origin = origin_of(url);
    BUNDLED_APP_ORIGINS.contains(&origin.as_str())
        || dev_url.is_some_and(|dev| origin_of(dev) == origin)
}

/// `scheme://host[:port]`. `Url::origin` can't be used: the URL spec makes the origin of a
/// non-special scheme such as `tauri:` opaque, so every `tauri://` URL would read as `null`.
fn origin_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    }
}

/// Decides a permission request from the webview's label and its top-level URL.
///
/// - Outside `main`, camera and microphone go to the engine's prompt, so the user decides.
///   Every other sensitive permission is denied.
/// - In `main` on the app's origin, camera and microphone are allowed without a prompt
///   (voice mode, photo capture). Anything else keeps the platform default.
/// - In `main` on any other origin, sensitive permissions are denied.
fn decide(
    label: &str,
    top_level_url: Option<&Url>,
    dev_url: Option<&Url>,
    kind: PermissionKind,
) -> PermissionResponse {
    if !is_sensitive(kind) {
        return PermissionResponse::Default;
    }
    if label != MAIN_WEBVIEW_LABEL {
        return match kind {
            PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Default,
            _ => PermissionResponse::Deny,
        };
    }
    let on_app_origin = top_level_url.is_some_and(|url| is_app_origin(url, dev_url));
    if !on_app_origin {
        return PermissionResponse::Deny;
    }
    match kind {
        PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

/// Registers the app-wide permission request handler.
pub fn configure<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.on_permission_request(|webview: Webview<R>, kind| {
        let dev_url = if cfg!(debug_assertions) {
            webview.config().build.dev_url.clone()
        } else {
            None
        };
        let top_level_url = webview.url().ok();
        decide(
            webview.label(),
            top_level_url.as_ref(),
            dev_url.as_ref(),
            kind,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn prompts_for_camera_and_microphone_outside_main() {
        let page = url("https://meet.example/");
        for kind in [PermissionKind::Microphone, PermissionKind::Camera] {
            assert_eq!(
                decide("sidebar-webview-1", Some(&page), None, kind),
                PermissionResponse::Default
            );
        }
    }

    #[test]
    fn denies_other_sensitive_permissions_outside_main() {
        let page = url("https://hostile.example/");
        for kind in [
            PermissionKind::Geolocation,
            PermissionKind::Notifications,
            PermissionKind::DisplayCapture,
        ] {
            assert_eq!(
                decide("sidebar-webview-1", Some(&page), None, kind),
                PermissionResponse::Deny
            );
        }
    }

    #[test]
    fn never_grants_silently_outside_main_even_on_the_app_origin() {
        let page = url("tauri://localhost/");
        assert_eq!(
            decide("panel", Some(&page), None, PermissionKind::Microphone),
            PermissionResponse::Default
        );
    }

    #[test]
    fn allows_camera_and_microphone_for_main_on_every_bundled_origin() {
        for origin in BUNDLED_APP_ORIGINS {
            let page = url(&format!("{origin}/chats/1"));
            for kind in [PermissionKind::Microphone, PermissionKind::Camera] {
                assert_eq!(
                    decide(MAIN_WEBVIEW_LABEL, Some(&page), None, kind),
                    PermissionResponse::Allow
                );
            }
        }
    }

    #[test]
    fn allows_main_on_the_dev_server_origin() {
        let dev = url("http://localhost:1420");
        let page = url("http://localhost:1420/settings");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                Some(&page),
                Some(&dev),
                PermissionKind::Microphone
            ),
            PermissionResponse::Allow
        );
    }

    #[test]
    fn denies_main_on_another_port_of_the_dev_host() {
        let dev = url("http://localhost:1420");
        let page = url("http://localhost:8080/");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                Some(&page),
                Some(&dev),
                PermissionKind::Camera
            ),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn denies_main_after_it_navigates_off_the_app_origin() {
        let page = url("https://hostile.example/");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                Some(&page),
                None,
                PermissionKind::Microphone
            ),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn denies_main_on_lookalike_hosts() {
        for page in [
            "https://tauri.localhost.hostile.example/",
            "tauri://hostile.example/",
            "http://tauri.localhost:8080/",
        ] {
            assert_eq!(
                decide(
                    MAIN_WEBVIEW_LABEL,
                    Some(&url(page)),
                    None,
                    PermissionKind::Microphone
                ),
                PermissionResponse::Deny,
                "{page}"
            );
        }
    }

    #[test]
    fn denies_main_when_its_url_is_unknown() {
        assert_eq!(
            decide(MAIN_WEBVIEW_LABEL, None, None, PermissionKind::Camera),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn leaves_other_sensitive_permissions_in_main_to_the_platform() {
        let page = url("tauri://localhost/");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                Some(&page),
                None,
                PermissionKind::Geolocation
            ),
            PermissionResponse::Default
        );
    }

    #[test]
    fn leaves_non_sensitive_permissions_to_the_platform() {
        let page = url("https://example.com/");
        assert_eq!(
            decide("panel", Some(&page), None, PermissionKind::Autoplay),
            PermissionResponse::Default
        );
    }
}
