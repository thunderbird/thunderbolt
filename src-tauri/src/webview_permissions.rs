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
//! system browser, not the panel. Android has no per-site prompt: wry's
//! `RustWebChromeClient` asks for the OS runtime permission and then grants the page, so
//! `Default` there is a grant to whoever asked once the app holds the OS permission.
//!
//! Which requests reach the handler depends on the engine. wry's WKWebView delegate passes
//! only camera and microphone, so on macOS and iOS WebKit itself decides geolocation,
//! notifications and screen capture (it refuses them in the panel). WebView2 reports screen
//! capture as `PermissionKind::Other`, which this policy leaves to WebView2's prompt.
//!
//! The handler is registered on `tauri::Builder`, so it also covers webviews the frontend
//! creates from JavaScript (the browser panel). It only learns the webview label and the
//! permission kind: wry drops the requesting origin. That is why `main` is judged by its
//! top-level page, which [`MainPage`] records as each navigation commits. Reading it with
//! `Webview::url` instead would deadlock Android: wry calls the handler on the UI thread,
//! and `url` waits for that same thread to answer, so the app hangs for 10 s and wry then
//! panics on the late reply.
//!
//! Frames inside `main` are judged by `main`'s page, not their own origin. On macOS, iOS and
//! Windows that never matters for app frames: the permissions policy defaults camera and
//! microphone to `'self'`, so a cross-origin or opaque-origin frame (mini apps, which also
//! set `allow=""`, and sandboxed artifacts) is refused by the engine first. Android WebView
//! can pass such a frame's request on, labelled `main`, and it is then allowed like the app
//! itself. Closing that needs the request's origin, which wry would have to expose
//! (Android's `PermissionRequest.getOrigin()`).

use std::sync::Mutex;

use tauri::webview::{PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{Manager, Runtime, Url, Webview};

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

/// The page `main` last committed to. Every engine reports `PageLoadEvent::Started` once
/// the navigation commits (after redirects, before the page's scripts run), so a page sees
/// its own URL here by the time it can ask for a permission. History API changes keep the
/// origin, so they need no tracking.
#[derive(Default)]
struct MainPage(Mutex<Option<Url>>);

impl MainPage {
    fn record(&self, label: &str, event: PageLoadEvent, url: &Url) {
        if label == MAIN_WEBVIEW_LABEL && event == PageLoadEvent::Started {
            *self.0.lock().unwrap() = Some(url.clone());
        }
    }

    fn url(&self) -> Option<Url> {
        self.0.lock().unwrap().clone()
    }
}

/// Decides a permission request from the webview's label and `main`'s current page.
///
/// - Outside `main`, camera and microphone go to the engine's prompt, so the user decides.
///   Every other sensitive permission is denied.
/// - In `main` on the app's origin, camera and microphone are allowed without a prompt
///   (voice mode). Anything else keeps the platform default.
/// - In `main` on any other origin, or before its first page commits, sensitive
///   permissions are denied.
fn decide(
    label: &str,
    main_page: Option<&Url>,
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
    if !main_page.is_some_and(|url| is_app_origin(url, dev_url)) {
        return PermissionResponse::Deny;
    }
    match kind {
        PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

/// Registers the app-wide permission request handler and the page tracking it relies on.
pub fn configure<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    // A plugin hook, because `Builder::on_page_load` holds one handler and a later call
    // would silently replace this one.
    let page_tracker = tauri::plugin::Builder::<R>::new("main-page-tracker")
        .on_page_load(|webview, payload| {
            webview
                .state::<MainPage>()
                .record(webview.label(), payload.event(), payload.url());
        })
        .build();

    builder
        .manage(MainPage::default())
        .plugin(page_tracker)
        .on_permission_request(|webview: Webview<R>, kind| {
            let label = webview.label();
            let main_page = webview.state::<MainPage>().url();
            let response = decide(
                label,
                main_page.as_ref(),
                app_origin::dev_server_url(&webview),
                kind,
            );
            if response == PermissionResponse::Deny && label == MAIN_WEBVIEW_LABEL {
                let page = main_page.map_or_else(
                    || String::from("a page that has not loaded"),
                    |url| app_origin::origin_of(&url),
                );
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
        for kind in OTHER_SENSITIVE {
            assert_eq!(
                decide("sidebar-webview-1", Some(&page), None, kind),
                PermissionResponse::Deny,
                "{kind:?}"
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
    fn denies_main_on_the_dev_server_origin_outside_tauri_dev() {
        let page = url("http://localhost:1420/");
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
        for kind in [PermissionKind::Microphone, PermissionKind::Camera]
            .into_iter()
            .chain(OTHER_SENSITIVE)
        {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, Some(&page), None, kind),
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
    fn denies_main_before_its_first_page_commits() {
        for kind in [PermissionKind::Microphone, PermissionKind::Camera]
            .into_iter()
            .chain(OTHER_SENSITIVE)
        {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, None, None, kind),
                PermissionResponse::Deny,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn leaves_other_sensitive_permissions_in_main_to_the_platform() {
        let page = url("tauri://localhost/");
        for kind in OTHER_SENSITIVE {
            assert_eq!(
                decide(MAIN_WEBVIEW_LABEL, Some(&page), None, kind),
                PermissionResponse::Default,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn leaves_non_sensitive_permissions_to_the_platform() {
        let page = url("https://example.com/");
        for kind in [
            PermissionKind::Autoplay,
            PermissionKind::LocalFonts,
            PermissionKind::Other,
        ] {
            assert_eq!(
                decide("panel", Some(&page), None, kind),
                PermissionResponse::Default,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn records_main_pages_as_they_commit() {
        let page = MainPage::default();
        page.record(
            MAIN_WEBVIEW_LABEL,
            PageLoadEvent::Started,
            &url("tauri://localhost/"),
        );
        assert_eq!(page.url(), Some(url("tauri://localhost/")));

        page.record(
            MAIN_WEBVIEW_LABEL,
            PageLoadEvent::Started,
            &url("https://hostile.example/"),
        );
        assert_eq!(page.url(), Some(url("https://hostile.example/")));
    }

    #[test]
    fn ignores_other_webviews_and_finished_loads() {
        let page = MainPage::default();
        page.record(
            "sidebar-webview-1",
            PageLoadEvent::Started,
            &url("https://hostile.example/"),
        );
        page.record(
            MAIN_WEBVIEW_LABEL,
            PageLoadEvent::Finished,
            &url("tauri://localhost/"),
        );
        assert_eq!(page.url(), None);
    }
}
