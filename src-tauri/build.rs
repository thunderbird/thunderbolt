/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

include!("src/app_commands.rs");

fn main() {
    #[cfg(feature = "gecko")]
    build_gecko_glue();

    println!("cargo:rerun-if-changed=src/app_commands.rs");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS))
            .plugin(
                "platform-utils",
                tauri_build::InlinedPlugin::new()
                    .commands(&[
                        "get_android_insets",
                        "set_bar_color",
                        "save_to_downloads",
                        "begin_save",
                        "append_save",
                        "finish_save",
                        "abort_save",
                        "copied_files",
                        "read_copied_file",
                    ])
                    .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
            ),
    )
    .expect("failed to run tauri-build");
}

/// Spike: compiles the host's half of the GeckoView glue from
/// spikes/gecko-embed-macos. Gecko runs in a helper process next to the
/// executable (tools/build-helper.sh), so nothing here needs Gecko.
#[cfg(feature = "gecko")]
fn build_gecko_glue() {
    let glue = "../spikes/gecko-embed-macos/host-tauri/glue";
    cc::Build::new()
        .file(format!("{glue}/geckoview_glue.m"))
        .file(format!("{glue}/gv_prompts.m"))
        .file(format!("{glue}/gv_channel.m"))
        .include(glue)
        .flag("-fobjc-arc")
        .flag("-fmodules")
        .compile("geckoview_glue");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=QuartzCore");
    println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    println!("cargo:rerun-if-changed={glue}");
}
