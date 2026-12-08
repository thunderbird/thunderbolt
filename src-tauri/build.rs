/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

fn main() {
    #[cfg(feature = "gecko")]
    build_gecko_glue();

    tauri_build::try_build(
        tauri_build::Attributes::new().plugin(
            "platform-utils",
            tauri_build::InlinedPlugin::new()
                .commands(&[
                    "get_android_insets",
                    "set_bar_color",
                    "save_to_downloads",
                    "copied_files",
                    "read_copied_file",
                ])
                .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
        ),
    )
    .expect("failed to run tauri-build");
}

/// Spike: compiles the GeckoView glue from spikes/gecko-embed-macos against the
/// headers of a `mobile/macos` Gecko objdir (`GECKO_OBJDIR`). XUL isn't linked:
/// the glue loads it when the in-app browser first opens.
#[cfg(feature = "gecko")]
fn build_gecko_glue() {
    let objdir = std::env::var("GECKO_OBJDIR")
        .expect("GECKO_OBJDIR must point at a mobile/macos Gecko objdir");
    let glue = "../spikes/gecko-embed-macos/host-tauri/glue";
    cc::Build::new()
        .file(format!("{glue}/geckoview_glue.m"))
        .include(format!("{objdir}/dist/include"))
        .include(glue)
        .flag("-fobjc-arc")
        .flag("-fmodules")
        .flag("-Wno-macro-redefined")
        .compile("geckoview_glue");
    // XUL finds its sibling libraries (libnss3, libmozglue...) through the executable's rpath.
    println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    println!("cargo:rerun-if-env-changed=GECKO_OBJDIR");
    println!("cargo:rerun-if-changed={glue}");
}
