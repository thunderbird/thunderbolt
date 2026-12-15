/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

fn main() {
  // generate_context! embeds the frontend, so a change there rebuilds the app.
  println!("cargo:rerun-if-changed=frontend");
  tauri_build::build()
}
