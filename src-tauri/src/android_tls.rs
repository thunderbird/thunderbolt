/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Android: lets Rust verify TLS certificates with the system's trust store.
//!
//! tauri-plugin-http's reqwest verifies certificates with
//! rustls-platform-verifier, which asks Android's `X509TrustManager` through
//! JNI. It needs the JVM, the app's context and its class loader first, or
//! the first HTTPS request panics. Nothing in Tauri hands them over.
//!
//! The verifier's Java half ships in the `rustls-platform-verifier-android`
//! crate as a local Maven repository, which the Gradle project must add.

use jni::{objects::JObject, JNIEnv};
use tauri::Runtime;
use tauri_runtime::RuntimeHandle;

/// Initializes the verifier on the UI thread, where the app's class loader is
/// the current one. Runs once the event loop starts, long before the first
/// request.
pub fn init<R: Runtime>(app: &tauri::App<R>) {
    app.handle()
        .runtime_handle()
        .run_on_android_context(|env, activity, _webview| {
            if let Err(error) = init_with_activity(env, activity) {
                eprintln!("Could not initialize the TLS certificate verifier: {error}");
            }
        });
}

fn init_with_activity(env: &mut JNIEnv, activity: &JObject) -> jni::errors::Result<()> {
    // The application context, so the verifier doesn't hold on to the
    // first activity.
    let context = env
        .call_method(
            activity,
            "getApplicationContext",
            "()Landroid/content/Context;",
            &[],
        )?
        .l()?;
    rustls_platform_verifier::android::init_with_env(env, context)
}
