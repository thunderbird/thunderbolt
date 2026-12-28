/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/// The app's own commands, declared to Tauri's ACL by `build.rs`, which `include!`s this file
/// (so no inner `//!` docs here).
///
/// Without an app ACL manifest, Tauri checks custom commands only for remote origins, so any
/// webview showing a local URL could call all of them. Declaring them makes every call pass
/// the ACL, and `capabilities/default.json` grants them to `main` alone. A command registered
/// in `generate_handler!` but missing here is refused everywhere, so add new commands to both.
pub const APP_COMMANDS: &[&str] = &[
    "show_main_window",
    "hide_main_window",
    "initialize_tray",
    "set_interface_style",
    "start_oauth_server",
    "stop_oauth_server",
    "install_thunderbolt_cli",
    "retry_webview_after_crash",
    "browser_create",
    "browser_create_artifact",
    "browser_artifact_metrics",
    "browser_present",
    "browser_set_visibility",
    "browser_navigate",
    "browser_action",
    "browser_get_state",
    "browser_close",
    "browser_agent_snapshot",
    "browser_agent_action",
    "browser_begin_agent_action",
    "browser_cancel_agent_action",
    "browser_set_picker",
    "browser_set_inline_links",
    "browser_poll_picker",
    "browser_configure_shortcuts",
    "browser_resize_update",
    "browser_resize_drag",
    "browser_resize_raise",
    "agent_preview_start",
    "agent_preview_status",
    "agent_preview_stop",
    "agent_pick_workspace",
    "agent_fs",
    "agent_cleanup_output_files",
    "agent_prepare_command",
    "agent_cancel_command",
    "agent_forget_command",
    "agent_exec",
];

#[cfg(test)]
pub(crate) mod tests {
    use super::APP_COMMANDS;
    use tauri::ipc::InvokeResponse;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{
        App, LogicalPosition, LogicalSize, Url, Webview, WebviewBuilder, WebviewUrl,
        WebviewWindowBuilder,
    };

    /// The bundled frontend's origin, which Tauri treats as local.
    pub(crate) const LOCAL_URL: &str = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };

    /// An app with the real capabilities and a handler that accepts every command, so a
    /// refusal can only come from the ACL.
    pub(crate) fn app() -> App<MockRuntime> {
        mock_builder()
            .invoke_handler(|invoke| {
                invoke.resolver.resolve(());
                true
            })
            .build(tauri::generate_context!(test = true))
            .unwrap()
    }

    /// Sends `cmd` to `webview` as Tauri's IPC would, with `url` as the request URL the
    /// engine reported, and returns Tauri's answer.
    pub(crate) fn respond(webview: &Webview<MockRuntime>, cmd: &str, url: &str) -> InvokeResponse {
        let request = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: Url::parse(url).unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        // `tauri::test::get_ipc_response` takes only types that are `AsRef<Webview>`, which a
        // child webview is not, so this is its body.
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        webview.clone().on_message(
            request,
            Box::new(move |_webview, _cmd, response, _callback, _error| {
                tx.send(response).unwrap();
            }),
        );
        rx.recv().unwrap()
    }

    fn invoke(webview: &Webview<MockRuntime>, cmd: &str, url: &str) -> bool {
        matches!(respond(webview, cmd, url), InvokeResponse::Ok(_))
    }

    #[test]
    fn main_may_call_every_app_command() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        for cmd in APP_COMMANDS {
            assert!(invoke(main.as_ref(), cmd, LOCAL_URL), "{cmd}");
        }
    }

    #[test]
    fn other_webviews_on_a_local_url_are_refused_every_app_command() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let preview = main
            .as_ref()
            .window()
            .add_child(
                WebviewBuilder::new("sidebar-webview-test", WebviewUrl::default()),
                LogicalPosition::new(0, 0),
                LogicalSize::new(100, 100),
            )
            .unwrap();
        let other_window = WebviewWindowBuilder::new(&app, "other", WebviewUrl::default())
            .build()
            .unwrap();
        for cmd in APP_COMMANDS {
            assert!(!invoke(&preview, cmd, LOCAL_URL), "{cmd} in a preview");
            assert!(
                !invoke(other_window.as_ref(), cmd, LOCAL_URL),
                "{cmd} in another window"
            );
        }
    }

    #[test]
    fn main_is_refused_app_commands_from_a_remote_page() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        for cmd in APP_COMMANDS {
            assert!(!invoke(main.as_ref(), cmd, "https://example.com/"), "{cmd}");
        }
    }

    #[test]
    fn the_resize_grip_may_only_report_drags() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let grip = main
            .as_ref()
            .window()
            .add_child(
                WebviewBuilder::new("browser-resize-handle", WebviewUrl::default()),
                LogicalPosition::new(0, 0),
                LogicalSize::new(10, 10),
            )
            .unwrap();
        for cmd in APP_COMMANDS {
            assert_eq!(
                invoke(&grip, cmd, LOCAL_URL),
                *cmd == "browser_resize_drag",
                "{cmd} in the grip"
            );
        }
    }
}
