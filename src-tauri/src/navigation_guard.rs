/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Which pages each webview may load.
//!
//! - Preview webviews (the browser panel) show web pages only. They must never reach the app's
//!   own content: Tauri treats a local URL as trusted, so a preview that navigated itself to
//!   `tauri://localhost` would count as the app.
//! - `main` shows the app only. A link in tool output or a `<meta http-equiv=refresh>` must not
//!   swap the app for an attacker's page (Jan's GHSA-j6hv-vhmg-vpj6 and GHSA-p283-6wfr-f93j).
//!
//! Tauri's navigation hook only gets the URL, and WebKit (macOS, iOS, Linux) and Android
//! WebView also ask it about every iframe load, while WebView2 asks only about top-level
//! navigations. `main` frames https mini apps, so outside Windows the hook has to let http(s)
//! through for `main`. The top-level check then runs when a navigation commits: page-load
//! events fire for the main frame only on every engine, and a `main` that commits anything
//! but app content is sent back to the app before it can be used.
//!
//! On Linux a commit is too late: the page has already run its first scripts, with Tauri's IPC.
//! WebKitGTK's response decision says which frame it is for, so the `linux` module drops every
//! top-level response in `main` that is not the app, before its document is created.

use tauri::plugin::TauriPlugin;
use tauri::webview::PageLoadEvent;
use tauri::{Runtime, Url, Webview};

use crate::app_origin::{self, is_app_origin};
use crate::engine_support;

const MAIN_WEBVIEW_LABEL: &str = "main";

/// What the platform's engine tells the navigation hook, and what it can be trusted with.
#[derive(Clone, Copy)]
struct Engine {
    /// The hook sees top-level navigations only (WebView2), never iframe loads.
    top_level_only: bool,
    /// Previews may load web pages. Off on Linux, where WebKitGTK cannot tell which frame sent
    /// an IPC message, and on engines that no longer get security updates (see
    /// `engine_support`); external pages then open in the system browser instead.
    remote_previews: bool,
}

/// This machine's engine. Read once: the OS and WebView2 versions do not change while the app runs.
fn current_engine() -> Engine {
    Engine {
        top_level_only: cfg!(windows),
        remote_previews: !cfg!(target_os = "linux") && engine_support::engine_is_patched(),
    }
}

/// `about:blank` and `about:srcdoc`, which take their origin from whoever opened them.
fn is_empty_document(url: &Url) -> bool {
    url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc")
}

/// The app's own origins and the hosts Windows and Android serve app protocols from
/// (`http://<protocol>.localhost`), none of which a preview may reach.
fn is_app_host(url: &Url, dev_url: Option<&Url>) -> bool {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    is_app_origin(url, dev_url) || host.ends_with(".localhost")
}

/// Whether a preview webview may load `url`. `blob:` and `data:` are let through because
/// WebKit asks about iframe loads too: a blob takes its creator's origin and `data:` is
/// opaque, so neither can hold the app's origin in a webview that never loaded the app.
fn preview_allows(url: &Url, dev_url: Option<&Url>, engine: Engine) -> bool {
    match url.scheme() {
        "http" | "https" => engine.remote_previews && !is_app_host(url, dev_url),
        "blob" | "data" => true,
        _ => is_empty_document(url),
    }
}

/// Whether `main` may commit to `url` as its top-level page.
fn main_may_show(url: &Url, dev_url: Option<&Url>) -> bool {
    is_app_origin(url, dev_url) || is_empty_document(url)
}

/// Whether `main` may start loading `url`. Where the hook also sees iframe loads, http(s) has
/// to pass for mini apps, and [`main_may_show`] catches a top-level page once it commits.
fn main_allows(url: &Url, dev_url: Option<&Url>, engine: Engine) -> bool {
    main_may_show(url, dev_url)
        || !engine.top_level_only && matches!(url.scheme(), "http" | "https")
}

fn allows_navigation(label: &str, url: &Url, dev_url: Option<&Url>, engine: Engine) -> bool {
    if label == MAIN_WEBVIEW_LABEL {
        main_allows(url, dev_url, engine)
    } else {
        preview_allows(url, dev_url, engine)
    }
}

/// Guards navigation in every webview, including the ones created from JavaScript.
// shortcut: Tauri skips plugin hooks until it registers a JS-created webview, so the first load
// relies on registration winning that race; re-check the native smoke on Tauri upgrades.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let engine = current_engine();
    let builder = tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(move |webview, url| {
            let allowed = allows_navigation(
                webview.label(),
                url,
                app_origin::dev_server_url(webview),
                engine,
            );
            if !allowed {
                eprintln!(
                    "Blocked webview {} from loading {}",
                    webview.label(),
                    app_origin::origin_of(url)
                );
            }
            allowed
        })
        .on_page_load(|webview, payload| {
            if webview.label() != MAIN_WEBVIEW_LABEL || payload.event() != PageLoadEvent::Started {
                return;
            }
            let dev_url = app_origin::dev_server_url(webview);
            if main_may_show(payload.url(), dev_url) {
                return;
            }
            eprintln!(
                "The main webview committed to {}; returning to the app",
                app_origin::origin_of(payload.url())
            );
            return_to_app(webview);
        });
    #[cfg(target_os = "linux")]
    let builder = builder.on_webview_ready(linux::pin_main);
    builder.build()
}

fn return_to_app<R: Runtime>(webview: &Webview<R>) {
    if let Err(error) = webview.navigate(app_origin::app_entry_url(webview)) {
        eprintln!("Could not return the main webview to the app: {error}");
    }
}

/// Keeps `main`'s top-level document on the app before another page can exist there (see the
/// module docs). The commit check in [`init`] stays as the fallback.
#[cfg(any(target_os = "linux", test))]
mod linux {
    use tauri::Url;

    /// Whether `uri` is the app as Linux serves it: `tauri://localhost`, or the dev server under
    /// `tauri dev`. Stricter than [`crate::app_origin::is_app_origin`], because Linux never serves
    /// the app from `http(s)://tauri.localhost`.
    fn is_app_content(uri: &str, dev_url: Option<&Url>) -> bool {
        Url::parse(uri).is_ok_and(|url| {
            (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || crate::app_origin::is_dev_server(&url, dev_url)
        })
    }

    /// What `main` does with a response for its top-level document.
    #[derive(Debug, PartialEq)]
    enum TopLevelResponse {
        /// The app itself: WebKit handles it as usual.
        Load,
        /// An attachment never becomes a document, so it is saved, as WebKit does by default.
        Download,
        /// Anything else would put another page in place of the app.
        Drop,
    }

    /// Decides a top-level response in `main` from its URL and `Content-Disposition` header. The
    /// disposition type is read the way WebKit reads it: the text before the first `;`.
    fn top_level_response(
        uri: &str,
        content_disposition: Option<&str>,
        dev_url: Option<&Url>,
    ) -> TopLevelResponse {
        if is_app_content(uri, dev_url) {
            return TopLevelResponse::Load;
        }
        let is_attachment = content_disposition.is_some_and(|header| {
            let kind = header.split(';').next().unwrap_or_default();
            kind.trim().eq_ignore_ascii_case("attachment")
        });
        if is_attachment {
            TopLevelResponse::Download
        } else {
            TopLevelResponse::Drop
        }
    }

    /// Pins `main` once its webview exists.
    #[cfg(target_os = "linux")]
    pub(super) fn pin_main<R: tauri::Runtime>(webview: tauri::Webview<R>) {
        if webview.label() != super::MAIN_WEBVIEW_LABEL {
            return;
        }
        let dev_url = crate::app_origin::dev_server_url(&webview).cloned();
        webview
            .with_webview(move |main| {
                let main = main
                    .downcast_ref::<tauri_runtime_wry::Webview>()
                    .expect("Linux runs main on Wry")
                    .inner();
                hide_open_link(&main, dev_url.clone());
                pin_top_document(&main, dev_url);
            })
            .expect("the main webview must be pinned to the app");
    }

    /// Drops every main-frame response in `main` that is not the app, before its document is
    /// created. The navigation hook cannot: WebKitGTK reports frame navigations too, without
    /// saying which frame, and Mini Apps load https pages in frames.
    #[cfg(target_os = "linux")]
    fn pin_top_document(webview: &webkit2gtk::WebView, dev_url: Option<Url>) {
        use webkit2gtk::glib::Cast;
        use webkit2gtk::{
            PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision,
            ResponsePolicyDecisionExt, URIRequestExt, URIResponseExt, WebViewExt,
        };

        webview.connect_decide_policy(move |_, decision, kind| {
            if kind != PolicyDecisionType::Response {
                return false;
            }
            let Some(response) = decision.dynamic_cast_ref::<ResponsePolicyDecision>() else {
                return false;
            };
            if !response.is_main_frame_main_resource() {
                return false;
            }
            let uri = response.request().and_then(|request| request.uri());
            let content_disposition = response
                .response()
                .and_then(|response| response.http_headers())
                .and_then(|headers| headers.one("Content-Disposition"));
            match top_level_response(
                uri.as_deref().unwrap_or_default(),
                content_disposition.as_deref(),
                dev_url.as_ref(),
            ) {
                TopLevelResponse::Load => false,
                TopLevelResponse::Download => {
                    decision.download();
                    true
                }
                TopLevelResponse::Drop => {
                    decision.ignore();
                    true
                }
            }
        });
    }

    /// Takes "Open Link" and "Open Link in New Window" off the context menu of a link that leaves
    /// the app. The first would load the page in `main`, where `pin_top_document` drops it, and the
    /// second asks for a window that is never created, so both would do nothing. A left click
    /// still opens the link in the system browser, and "Copy Link" stays.
    #[cfg(target_os = "linux")]
    fn hide_open_link(webview: &webkit2gtk::WebView, dev_url: Option<Url>) {
        use webkit2gtk::{
            ContextMenuAction, ContextMenuExt, ContextMenuItemExt, HitTestResultExt, WebViewExt,
        };

        webview.connect_context_menu(move |_, menu, _, hit| {
            let leaves_app = hit.context_is_link()
                && !hit
                    .link_uri()
                    .is_some_and(|uri| is_app_content(&uri, dev_url.as_ref()));
            if leaves_app {
                for item in menu.items() {
                    if matches!(
                        item.stock_action(),
                        ContextMenuAction::OpenLink | ContextMenuAction::OpenLinkInNewWindow
                    ) {
                        menu.remove(&item);
                    }
                }
            }
            false
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn is_app(url: &str, dev_url: Option<&str>) -> bool {
            let dev_url = dev_url.map(|dev| Url::parse(dev).unwrap());
            is_app_content(url, dev_url.as_ref())
        }

        #[test]
        fn top_document_must_be_the_app() {
            for url in ["tauri://localhost", "tauri://localhost/chats/1?x=1#y"] {
                assert!(is_app(url, None), "{url}");
            }
            for url in [
                "https://example.com/",
                "http://127.0.0.1:9000/",
                "http://localhost:1420/",
                "http://tauri.localhost/",
                "https://tauri.localhost/",
                "tauri://example.com/",
                "tauri://localhost.example.com/",
                "asset://localhost/report.html",
                "blob:tauri://localhost/0b5b0e6c-7f3e-4e0e-9a4e-2f6d6b1d8c11",
                "data:text/html,<p>hi</p>",
                "about:blank",
                "",
                "not a url",
            ] {
                assert!(!is_app(url, None), "{url}");
            }
        }

        #[test]
        fn top_document_may_be_the_dev_server_only_on_its_own_origin() {
            let dev = Some("http://localhost:1420");
            assert!(is_app("http://localhost:1420/chats/1", dev));
            assert!(!is_app("http://localhost:1421/", dev));
            assert!(!is_app("https://localhost:1420/", dev));
            assert!(!is_app("https://example.com/", dev));
        }

        #[test]
        fn top_level_response_drops_other_pages_but_saves_their_attachments() {
            use TopLevelResponse::{Download, Drop, Load};
            let page = "https://example.com/report";
            for (uri, disposition, expected) in [
                ("tauri://localhost/chats/1", None, Load),
                ("tauri://localhost/export", Some("attachment"), Load),
                (page, None, Drop),
                (page, Some("inline"), Drop),
                (page, Some("inline; filename=\"attachment\""), Drop),
                (page, Some("attachments"), Drop),
                (page, Some(""), Drop),
                (page, Some("attachment"), Download),
                (page, Some("Attachment; filename=\"report.bin\""), Download),
                (page, Some("  attachment ;filename=report.html"), Download),
                ("", Some("attachment"), Download),
            ] {
                assert_eq!(
                    top_level_response(uri, disposition, None),
                    expected,
                    "{uri} {disposition:?}"
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEBKIT: Engine = Engine {
        top_level_only: false,
        remote_previews: true,
    };
    const WEBVIEW2: Engine = Engine {
        top_level_only: true,
        remote_previews: true,
    };
    const WEBKITGTK: Engine = Engine {
        top_level_only: false,
        remote_previews: false,
    };
    const ENGINES: [Engine; 3] = [WEBKIT, WEBVIEW2, WEBKITGTK];
    const PREVIEW: &str = "sidebar-webview-1";

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    fn allows(label: &str, value: &str, dev_url: Option<&str>, engine: Engine) -> bool {
        let dev_url = dev_url.map(url);
        allows_navigation(label, &url(value), dev_url.as_ref(), engine)
    }

    #[test]
    fn previews_load_web_pages_where_the_engine_allows_them() {
        for engine in [WEBKIT, WEBVIEW2] {
            for page in [
                "https://example.com/",
                "http://example.com/",
                "http://127.0.0.1:8000/",
                "http://localhost:3000/",
            ] {
                assert!(allows(PREVIEW, page, None, engine), "{page}");
            }
        }
        assert!(!allows(PREVIEW, "https://example.com/", None, WEBKITGTK));
    }

    #[test]
    fn previews_never_reach_app_content() {
        for engine in ENGINES {
            for page in [
                "tauri://localhost/index.html",
                "tauri://localhost",
                "tauri://hostile.example/",
                "asset://localhost/%2Fetc%2Fpasswd",
                "http://tauri.localhost/index.html",
                "https://tauri.localhost/index.html",
                "http://tauri.localhost./index.html",
                "http://asset.localhost/etc/passwd",
                "http://ipc.localhost/install_thunderbolt_cli",
                "https://evil.tauri.localhost/",
                "file:///etc/passwd",
                "ipc://localhost/install_thunderbolt_cli",
                "javascript:alert(1)",
            ] {
                assert!(!allows(PREVIEW, page, None, engine), "{page}");
            }
        }
    }

    #[test]
    fn previews_never_reach_the_dev_server() {
        let dev = Some("http://localhost:1420");
        for engine in ENGINES {
            assert!(!allows(
                PREVIEW,
                "http://localhost:1420/index.html",
                dev,
                engine
            ));
        }
        assert!(allows(PREVIEW, "http://localhost:1421/", dev, WEBKIT));
    }

    #[test]
    fn previews_keep_documents_without_an_origin_of_their_own() {
        for engine in ENGINES {
            for page in [
                "about:blank",
                "about:srcdoc",
                "blob:https://example.com/0b8e",
                "data:text/html,hi",
            ] {
                assert!(allows(PREVIEW, page, None, engine), "{page}");
            }
        }
    }

    #[test]
    fn main_loads_app_content() {
        for engine in ENGINES {
            for page in [
                "tauri://localhost/index.html",
                "http://tauri.localhost/",
                "https://tauri.localhost/",
                "about:blank",
                "about:srcdoc",
            ] {
                assert!(allows(MAIN_WEBVIEW_LABEL, page, None, engine), "{page}");
            }
            assert!(allows(
                MAIN_WEBVIEW_LABEL,
                "http://localhost:1420/settings",
                Some("http://localhost:1420"),
                engine
            ));
        }
    }

    #[test]
    fn main_never_loads_other_local_schemes() {
        for engine in ENGINES {
            for page in [
                "tauri://hostile.example/",
                "asset://localhost/%2Fetc%2Fpasswd",
                "file:///etc/passwd",
                "data:text/html,hi",
                "blob:https://example.com/0b8e",
                "about:config",
            ] {
                assert!(!allows(MAIN_WEBVIEW_LABEL, page, None, engine), "{page}");
            }
        }
    }

    #[test]
    fn webview2_blocks_external_pages_in_main_before_they_load() {
        for page in [
            "https://example.com/",
            "http://example.com/",
            "http://localhost:1420/",
        ] {
            assert!(!allows(MAIN_WEBVIEW_LABEL, page, None, WEBVIEW2), "{page}");
        }
    }

    #[test]
    fn webkit_lets_http_frames_load_in_main() {
        for engine in [WEBKIT, WEBKITGTK] {
            assert!(allows(
                MAIN_WEBVIEW_LABEL,
                "https://mini-app.example/",
                None,
                engine
            ));
        }
    }

    #[test]
    fn main_may_only_commit_to_app_content() {
        let dev = url("http://localhost:1420");
        for page in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "http://localhost:1420/",
            "about:blank",
        ] {
            assert!(main_may_show(&url(page), Some(&dev)), "{page}");
        }
        for page in [
            "https://example.com/",
            "http://localhost:1421/",
            "https://evil.tauri.localhost/",
            "tauri://hostile.example/",
        ] {
            assert!(!main_may_show(&url(page), Some(&dev)), "{page}");
        }
        assert!(!main_may_show(&url("http://localhost:1420/"), None));
    }
}
