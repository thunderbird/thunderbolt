/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Compiles the host side of the Gecko glue (glue/*.m) into the runtime. Gecko
//! itself runs in `gecko-helper` (glue/helper), built apart by
//! tools/build-helper.sh: the host never loads it.

fn main() {
  // Android has no glue: GeckoView's Java API stands in for it
  // (src/engine/android.rs).
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
    return;
  }
  let glue = [
    "glue/geckoview_glue.m",
    "glue/gv_prompts.m",
    "glue/gv_channel.m",
  ];
  cc::Build::new()
    .files(glue)
    .include("glue")
    .flag("-fobjc-arc")
    .flag("-fmodules")
    .compile("geckoview_glue");
  for file in glue.iter().chain(&[
    "glue/geckoview_glue.h",
    "glue/gv_prompts.h",
    "glue/gv_channel.h",
    "glue/gv_remote_accessibility.h",
  ]) {
    println!("cargo:rerun-if-changed={file}");
  }
  println!("cargo:rustc-link-lib=framework=AppKit");
  println!("cargo:rustc-link-lib=framework=QuartzCore");
  println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
}
