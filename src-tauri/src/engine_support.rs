/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Whether the system web engine still gets security updates, which the browser panel needs
//! before it may load arbitrary sites.
//!
//! - macOS: WKWebView is the system WebKit, patched only while Apple ships Safari for that
//!   macOS. Apple's list is <https://support.apple.com/en-us/100100>.
//! - Windows: WebView2 is patched with Edge. The floor is the oldest Edge channel Microsoft
//!   still patches (Extended Stable); see
//!   <https://learn.microsoft.com/en-us/deployedge/microsoft-edge-relnotes-security>.
//!
//! The frontend mirrors these floors in `src/lib/browser-panel.ts`; change both together.
//! "Browser panel engine cutoff" in `docs/internals/architecture/tauri-shell.md` says when and how.

/// Oldest macOS major that still gets Safari security releases (Safari 27.2 covers Sequoia and Tahoe).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const OLDEST_PATCHED_MACOS_MAJOR: u64 = 15;

/// Oldest WebView2 runtime major Microsoft still patches (Edge Extended Stable 156).
#[cfg_attr(not(windows), allow(dead_code))]
const OLDEST_PATCHED_WEBVIEW2_MAJOR: u64 = 156;

/// Whether `version` (`major.minor…`) is at least `oldest_major`. An unreadable version fails closed.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn is_at_least(version: &str, oldest_major: u64) -> bool {
    version
        .split('.')
        .next()
        .and_then(|major| major.trim().parse::<u64>().ok())
        .is_some_and(|major| major >= oldest_major)
}

/// Whether this machine's web engine still gets security updates. Platforms whose engine is not
/// version-gated here (Linux previews are off for another reason; iOS and Android have none)
/// return true.
pub fn engine_is_patched() -> bool {
    #[cfg(target_os = "macos")]
    return is_at_least(
        &tauri_plugin_os::version().to_string(),
        OLDEST_PATCHED_MACOS_MAJOR,
    );
    #[cfg(windows)]
    return tauri::webview_version()
        .is_ok_and(|version| is_at_least(&version, OLDEST_PATCHED_WEBVIEW2_MAJOR));
    #[cfg(not(any(target_os = "macos", windows)))]
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_below_the_cutoff_is_unpatched() {
        for version in ["10.15.7", "10.16", "11.7.10", "13.6.0", "14.7.6"] {
            assert!(
                !is_at_least(version, OLDEST_PATCHED_MACOS_MAJOR),
                "{version}"
            );
        }
    }

    #[test]
    fn macos_at_or_above_the_cutoff_is_patched() {
        for version in ["15.0", "15.7.2", "26.1.0", "27.0"] {
            assert!(
                is_at_least(version, OLDEST_PATCHED_MACOS_MAJOR),
                "{version}"
            );
        }
    }

    #[test]
    fn webview2_is_checked_by_major() {
        assert!(!is_at_least("155.0.3200.1", OLDEST_PATCHED_WEBVIEW2_MAJOR));
        assert!(is_at_least("156.0.4314.127", OLDEST_PATCHED_WEBVIEW2_MAJOR));
        assert!(is_at_least("158.0.4370.61", OLDEST_PATCHED_WEBVIEW2_MAJOR));
    }

    #[test]
    fn unreadable_versions_fail_closed() {
        for version in ["", "Unknown", "abc.1", ".15"] {
            assert!(
                !is_at_least(version, OLDEST_PATCHED_MACOS_MAJOR),
                "{version:?}"
            );
        }
    }
}
