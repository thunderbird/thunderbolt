/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// C API over GeckoView for macOS, so Rust (Tauri) never touches Objective-C.
// Every function must be called on the main thread, with the host's NSApp
// already running.

#ifndef geckoview_glue_h
#define geckoview_glue_h

// Gecko → host events: type is "ready" (session is NULL), "location",
// "title", "security", "pagestart", "progress", "pagestop", "cangoback",
// "cangoforward", "crash" or "newtab"; value is the URL, title,
// "secure"/"insecure", the load's progress from 0 to 100, "true"/"false" for
// whether the session's history can go that way (sent with every location
// change), the link to open in a new tab (Command-click, middle click, or the
// link menu), or empty.
typedef void (*gv_event_fn)(void* session, const char* type, const char* value);

// Set the event callback and the profile folder's name (created in the
// temporary directory, so each launch's browsing is throwaway). Loads nothing:
// Gecko starts with the first gv_open.
void gv_init(gv_event_fn on_event, const char* profile_name);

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

// History and loading, as a browser's toolbar buttons do them.
void gv_go_back(void* session);
void gv_go_forward(void* session);
void gv_reload(void* session);
void gv_stop(void* session);

// Close the session, remove its view and free the handle.
void gv_close(void* session);

// The titles of the link menu shown on right-click, in the host's language.
void gv_set_menu_labels(const char* open_in_new_tab, const char* copy_link);

// If Gecko has started, start its quit and return 1: Gecko shuts down, then
// stops NSApp, which ends the host's event loop; the host must not exit
// itself meanwhile. Returns 0 if Gecko never started.
int gv_quit_if_running(void);

#endif
