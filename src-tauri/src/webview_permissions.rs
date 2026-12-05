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
//! Which requests reach the handler depends on the engine. wry's WKWebView delegate passes
//! only camera and microphone, so on macOS and iOS WebKit itself decides geolocation,
//! notifications and screen capture (it refuses them in the panel). WebView2 reports screen
//! capture as `PermissionKind::Other`, which this policy leaves to WebView2's prompt.
//!
//! The handler is registered on `tauri::Builder`, so it also covers webviews the frontend
//! creates from JavaScript (the browser panel). It only learns the webview label and the
//! permission kind: wry drops the requesting origin. That is why `main` is judged by its
//! top-level URL. On macOS, iOS and Windows, iframes inside `main` never get this far: the
//! permissions policy defaults camera and microphone to `'self'`, so a cross-origin or
//! opaque-origin frame (mini apps, which also set `allow=""`, and sandboxed artifacts) is
//! refused by the engine first. Android WebView does pass such a frame's request on, labelled
//! `main`; mini apps are hidden on phones, so no app iframe reaches it there today.
//!
//! On Android the top-level URL cannot be read here (see [`top_level`]), so `main` keeps the
//! platform default: Android's runtime permission prompt, as before this handler existed.

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Runtime, Url, Webview};

use crate::app_origin::{self, is_app_origin};

const MAIN_WEBVIEW_LABEL: &str = "main";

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

/// What the handler knows about the requesting webview's top-level page.
enum TopLevel {
    At(Url),
    /// Reading the URL failed.
    Unknown,
    /// The URL can't be read from inside the handler on this platform.
    Unreadable,
}

/// Reads the webview's top-level URL. On Android wry calls the handler on the UI thread,
/// and `Webview::url` waits for that same thread to answer: the app hangs for 10 s, then
/// wry panics on the late reply and the process aborts.
fn top_level<R: Runtime>(webview: &Webview<R>) -> TopLevel {
    if cfg!(target_os = "android") {
        return TopLevel::Unreadable;
    }
    webview.url().map_or(TopLevel::Unknown, TopLevel::At)
}

/// Decides a permission request from the webview's label and its top-level page.
///
/// - Outside `main`, camera and microphone go to the engine's prompt, so the user decides.
///   Every other sensitive permission is denied.
/// - In `main` on the app's origin, camera and microphone are allowed without a prompt
///   (voice mode). Anything else keeps the platform default.
/// - In `main` on any other origin, or when its URL failed to read, sensitive permissions
///   are denied.
/// - In `main` when the URL can't be read at all (Android), everything keeps the platform
///   default.
fn decide(
    label: &str,
    top_level: &TopLevel,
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
    match top_level {
        TopLevel::Unreadable => PermissionResponse::Default,
        TopLevel::At(url) if is_app_origin(url, dev_url) => match kind {
            PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        },
        TopLevel::At(_) | TopLevel::Unknown => PermissionResponse::Deny,
    }
}

/// Registers the app-wide permission request handler.
pub fn configure<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.on_permission_request(|webview: Webview<R>, kind| {
        let top_level = top_level(&webview);
        let label = webview.label();
        let response = decide(
            label,
            &top_level,
            app_origin::dev_server_url(&webview),
            kind,
        );
        if response == PermissionResponse::Deny && label == MAIN_WEBVIEW_LABEL {
            let page = match &top_level {
                TopLevel::At(url) => app_origin::origin_of(url),
                _ => String::from("an unknown page"),
            };
            eprintln!("Denied {kind:?} to the main webview on {page}");
        }
        response
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_origin::BUNDLED_APP_ORIGINS;

    const OTHER_SENSITIVE: [PermissionKind; 6] = [
        PermissionKind::DisplayCapture,
        PermissionKind::Geolocation,
        PermissionKind::Notifications,
        PermissionKind::ClipboardRead,
        PermissionKind::Midi,
        PermissionKind::Sensors,
    ];

    fn at(value: &str) -> TopLevel {
        TopLevel::At(Url::parse(value).unwrap())
    }

    #[test]
    fn prompts_for_camera_and_microphone_outside_main() {
        let page = at("https://meet.example/");
        for kind in [PermissionKind::Microphone, PermissionKind::Camera] {
            assert_eq!(
                decide("sidebar-webview-1", &page, None, kind),
                PermissionResponse::Default
            );
        }
    }

    #[test]
    fn denies_other_sensitive_permissions_outside_main() {
        let page = at("https://hostile.example/");
        for kind in OTHER_SENSITIVE {
            assert_eq!(
                decide("sidebar-webview-1", &page, None, kind),
                PermissionResponse::Deny,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn never_grants_silently_outside_main_even_on_the_app_origin() {
        let page = at("tauri://localhost/");
        assert_eq!(
            decide("panel", &page, None, PermissionKind::Microphone),
            PermissionResponse::Default
        );
    }

    #[test]
    fn allows_camera_and_microphone_for_main_on_every_bundled_origin() {
        for origin in BUNDLED_APP_ORIGINS {
            let page = at(&format!("{origin}/chats/1"));
            for kind in [PermissionKind::Microphone, PermissionKind::Camera] {
                assert_eq!(
                    decide(MAIN_WEBVIEW_LABEL, &page, None, kind),
                    PermissionResponse::Allow
                );
            }
        }
    }

    #[test]
    fn allows_main_on_the_dev_server_origin() {
        let dev = Url::parse("http://localhost:1420").unwrap();
        let page = at("http://localhost:1420/settings");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                &page,
                Some(&dev),
                PermissionKind::Microphone
            ),
            PermissionResponse::Allow
        );
    }

    #[test]
    fn denies_main_on_the_dev_server_origin_outside_tauri_dev() {
        let page = at("http://localhost:1420/");
        assert_eq!(
            decide(MAIN_WEBVIEW_LABEL, &page, None, PermissionKind::Microphone),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn denies_main_on_another_port_of_the_dev_host() {
        let dev = Url::parse("http://localhost:1420").unwrap();
        let page = at("http://localhost:8080/");
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                &page,
                Some(&dev),
                PermissionKind::Camera
            ),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn denies_main_after_it_navigates_off_the_app_origin() {
        let page = at("https://hostile.example/");
        for kind in [PermissionKind::Microphone, PermissionKind::Camera]
            .into_iter()
            .chain(OTHER_SENSITIVE)
        {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, &page, None, kind),
                PermissionResponse::Deny,
                "{kind:?}"
            );
        }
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
                    &at(page),
                    None,
                    PermissionKind::Microphone
                ),
                PermissionResponse::Deny,
                "{page}"
            );
        }
    }

    #[test]
    fn denies_main_when_its_url_fails_to_read() {
        assert_eq!(
            decide(
                MAIN_WEBVIEW_LABEL,
                &TopLevel::Unknown,
                None,
                PermissionKind::Camera
            ),
            PermissionResponse::Deny
        );
    }

    #[test]
    fn leaves_main_to_the_platform_when_its_url_is_unreadable() {
        for kind in [PermissionKind::Microphone, PermissionKind::Camera]
            .into_iter()
            .chain(OTHER_SENSITIVE)
        {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, &TopLevel::Unreadable, None, kind),
                PermissionResponse::Default,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn leaves_other_sensitive_permissions_in_main_to_the_platform() {
        let page = at("tauri://localhost/");
        for kind in OTHER_SENSITIVE {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, &page, None, kind),
                PermissionResponse::Default,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn leaves_non_sensitive_permissions_to_the_platform() {
        let page = at("https://example.com/");
        for kind in [
            PermissionKind::Autoplay,
            PermissionKind::LocalFonts,
            PermissionKind::Other,
        ] {
            assert_eq!(
                decide("panel", &page, None, kind),
                PermissionResponse::Default,
                "{kind:?}"
            );
        }
    }
}
