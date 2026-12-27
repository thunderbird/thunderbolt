/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Which origins count as Thunderbolt's own frontend, shared by the webview guards.

use tauri::{Manager, Runtime, Url, Webview};

/// Origins the bundled frontend is served from: `tauri://localhost` on macOS, iOS and
/// Linux, `http(s)://tauri.localhost` on Windows and Android.
pub const BUNDLED_APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// The bundled frontend's entry page on this platform (Tauri's default, non-https scheme).
const BUNDLED_ENTRY_URL: &str = if cfg!(any(windows, target_os = "android")) {
    "http://tauri.localhost/"
} else {
    "tauri://localhost/"
};

/// Where the app starts: the dev server under `tauri dev`, the bundled frontend otherwise.
pub fn app_entry_url<R: Runtime>(webview: &Webview<R>) -> Url {
    dev_server_url(webview)
        .cloned()
        .unwrap_or_else(|| Url::parse(BUNDLED_ENTRY_URL).expect("valid entry URL"))
}

/// The configured dev server URL, only while running under `tauri dev`. Any other build,
/// including `tauri build --debug`, must not trust a separate service on the dev port.
pub fn dev_server_url<R: Runtime>(webview: &Webview<R>) -> Option<&Url> {
    trusted_dev_url(webview.config().build.dev_url.as_ref(), tauri::is_dev())
}

fn trusted_dev_url(dev_url: Option<&Url>, is_dev: bool) -> Option<&Url> {
    dev_url.filter(|_| is_dev)
}

/// Whether `url` is Thunderbolt's own frontend: a bundled origin, or the dev server's.
pub fn is_app_origin(url: &Url, dev_url: Option<&Url>) -> bool {
    BUNDLED_APP_ORIGINS.contains(&origin_of(url).as_str()) || is_dev_server(url, dev_url)
}

/// Whether `url` is on the dev server's origin (same scheme, host and port).
pub fn is_dev_server(url: &Url, dev_url: Option<&Url>) -> bool {
    dev_url.is_some_and(|dev| origin_of(dev) == origin_of(url))
}

/// `scheme://host[:port]`. `Url::origin` can't be used: the URL spec makes the origin of a
/// non-special scheme such as `tauri:` opaque, so every `tauri://` URL would read as `null`.
pub fn origin_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn ignores_the_dev_server_outside_tauri_dev() {
        let dev = url("http://localhost:1420");
        assert_eq!(trusted_dev_url(Some(&dev), false), None);
        assert_eq!(trusted_dev_url(Some(&dev), true), Some(&dev));
    }

    #[test]
    fn keeps_tauri_origins_distinct() {
        assert_eq!(
            origin_of(&url("tauri://localhost/chats/1")),
            "tauri://localhost"
        );
        assert!(!is_app_origin(&url("tauri://hostile.example/"), None));
    }

    #[test]
    fn matches_the_dev_server_on_its_exact_origin_only() {
        let dev = url("http://localhost:1420");
        assert!(is_dev_server(
            &url("http://localhost:1420/settings"),
            Some(&dev)
        ));
        for other in [
            "http://localhost:1421/",
            "https://localhost:1420/",
            "http://127.0.0.1:1420/",
        ] {
            assert!(!is_dev_server(&url(other), Some(&dev)), "{other}");
        }
        assert!(!is_dev_server(&url("http://localhost:1420/"), None));
    }
}
