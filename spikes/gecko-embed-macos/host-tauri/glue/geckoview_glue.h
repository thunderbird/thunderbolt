/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// C API over GeckoView for macOS, so Rust (Tauri) never touches Objective-C.
// Every function must be called on the main thread, with the host's NSApp
// already running.

#ifndef geckoview_glue_h
#define geckoview_glue_h

// Gecko → host events: type is "ready" (session is NULL), "location",
// "title", "security", "pagestop" or "crash"; value is the URL, title,
// "secure"/"insecure", or empty.
typedef void (*gv_event_fn)(void* session, const char* type, const char* value);

// Set the event callback. Loads nothing: Gecko starts with the first gv_open.
void gv_init(gv_event_fn on_event);

// Open a session and put its view into the content view of ns_window (an
// NSWindow*), above the existing subviews (the Tauri webview). The first call
// loads XUL and starts Gecko; the view appears once Gecko is ready, and
// frames and loads given before then are applied then. Returns an opaque
// session handle at once.
void* gv_open(void* ns_window, const char* url);

// Position the session's view, in points, as a DOM rect in the Tauri
// webview's page.
void gv_set_frame(void* session, double x, double y, double width,
                  double height);

void gv_load(void* session, const char* url);
void gv_set_hidden(void* session, int hidden);

// If Gecko has started, start its quit and return 1: Gecko shuts down, then
// stops NSApp, which ends the host's event loop; the host must not exit
// itself meanwhile. Returns 0 if Gecko never started.
int gv_quit_if_running(void);

#endif
