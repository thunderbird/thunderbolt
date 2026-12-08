// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

use std::env;
use std::path::PathBuf;

/// Compiles the Objective-C GeckoView glue against the headers of a
/// `mobile/macos` Gecko objdir (`GECKO_OBJDIR`, default ~/Websites/firefox/obj-gv-macos).
/// XUL isn't linked: the glue loads it when the browser first opens.
/// Without the `gecko` feature (the WKWebView baseline), only Tauri's build.
fn main() {
    println!("cargo:rerun-if-env-changed=GECKO_OBJDIR");
    if env::var_os("CARGO_FEATURE_GECKO").is_some() {
        build_glue();
    }
    tauri_build::build();
}

fn build_glue() {
    let objdir = env::var("GECKO_OBJDIR").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(env::var("HOME").unwrap()).join("Websites/firefox/obj-gv-macos")
    });
    let dist = objdir.join("dist");

    cc::Build::new()
        .file("glue/geckoview_glue.m")
        .include(dist.join("include"))
        .include("glue")
        .flag("-fobjc-arc")
        .flag("-fmodules")
        .flag("-Wno-macro-redefined")
        .compile("geckoview_glue");

    // XUL finds its sibling libraries (libnss3, libmozglue...) through the
    // executable's rpath.
    println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
    println!("cargo:rerun-if-changed=glue");
}
