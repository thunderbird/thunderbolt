// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

use std::env;

/// Compiles the host's half of the Objective-C GeckoView glue: Gecko itself
/// runs in the helper (glue/helper, built by tools/build-helper.sh), so the
/// host needs neither Gecko's headers nor XUL.
/// Without the `gecko` feature (the WKWebView baseline), only Tauri's build.
fn main() {
    if env::var_os("CARGO_FEATURE_GECKO").is_some() {
        build_glue();
    }
    tauri_build::build();
}

fn build_glue() {
    cc::Build::new()
        .file("glue/geckoview_glue.m")
        .file("glue/gv_prompts.m")
        .file("glue/gv_channel.m")
        .include("glue")
        .flag("-fobjc-arc")
        .flag("-fmodules")
        .compile("geckoview_glue");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=QuartzCore");
    println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    println!("cargo:rerun-if-changed=glue");
}
