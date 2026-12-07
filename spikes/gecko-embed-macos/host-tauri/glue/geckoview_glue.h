/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// C API over GeckoView for macOS, so Rust (Tauri) never touches Objective-C.
// Every function must be called on the main thread.

#ifndef geckoview_glue_h
#define geckoview_glue_h

typedef void (*gv_run_loop_fn)(void* context);

// Gecko → host events: type is "location", "title", "security", "pagestop" or
// "crash"; value is the URL, title, "secure"/"insecure", or empty.
typedef void (*gv_event_fn)(void* session, const char* type, const char* value);

// Boot Gecko, then call run_loop (which must spin NSApp, e.g. Tauri's run) in
// place of Gecko's own [NSApp run]. Returns when the app quits.
int gv_main(int argc, char** argv, gv_run_loop_fn run_loop, void* context,
            gv_event_fn on_event);

// Call from run_loop before starting tao: Gecko already finished launching
// NSApp, so re-send applicationDidFinishLaunching: to the delegate tao
// installs, which is what starts Tauri. Also routes Cmd-Q (terminate:) to
// Gecko's quit.
void gv_replay_did_finish_launching(void);

// Start Gecko's quit. Gecko stops NSApp when done, so run_loop returns and
// gv_main finishes Gecko's shutdown; never exit the process directly.
void gv_request_quit(void);

// Open a session and put its view into the content view of ns_window (an
// NSWindow*), above the existing subviews (the Tauri webview). Returns an
// opaque session handle.
void* gv_open(void* ns_window, const char* url);

// Position the session's view in its parent, in points, top-left origin (the
// coordinate system of the Tauri webview's DOM).
void gv_set_frame(void* session, double x, double y, double width,
                  double height);

void gv_load(void* session, const char* url);
void gv_set_hidden(void* session, int hidden);

#endif
