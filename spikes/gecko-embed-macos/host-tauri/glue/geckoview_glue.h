/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// C API over GeckoView for macOS, so Rust (Tauri) never touches Objective-C.
// Every function must be called on the main thread, with the host's NSApp
// already running. Gecko itself runs in a helper process, `gecko-helper`
// next to the host's executable (see helper/gv_helper.m): the host shows its
// sessions and sends them their input, but never loads Gecko.

#ifndef geckoview_glue_h
#define geckoview_glue_h

// Gecko → host events: type is "ready" (session is NULL), "location",
// "title", "security", "pagestart", "progress", "pagestop", "cangoback",
// "cangoforward", "crash", "newtab", "popupblocked" or "loaderror"; value is the
// URL, title, "secure"/"insecure", the load's progress from 0 to 100,
// "true"/"false" for whether the session's history can go that way (sent with
// every location change), the link to open in a new tab (Command-click, middle
// click, the link menu, target=_blank or window.open), the URL of a popup
// Gecko's blocker stopped, a failed top-level load's Gecko codes as JSON
// ({"error": nsresult, "errorClass": nsINSSErrorsService class}; the failed URL
// arrives as the next "location"), or empty.
typedef void (*gv_event_fn)(void* session, const char* type, const char* value);

// Set the event callback and the profile folder's name (created in the
// temporary directory, so each launch's browsing is throwaway). Starts
// nothing: the helper starts with the first gv_open.
void gv_init(gv_event_fn on_event, const char* profile_name);

// Open a session and put its view into the content view of ns_window (an
// NSWindow*), above the existing subviews (the Tauri webview). The first call
// starts the helper; the view shows content once Gecko is ready. Returns an
// opaque session handle at once. If the helper dies, every session reports
// "crash"; reloading one (gv_reload, gv_load) opens it in a new helper.
// `url` must be http or https; anything else opens about:blank. `opener` is
// the session whose page asked for this one (a link opened in a new tab or
// window): it loads with that page's principal. Every other load, the host's
// included, gets a null principal, as a link from outside the browser would,
// so Gecko's own checks keep file:, chrome: and about: pages out.
void* gv_open(void* ns_window, const char* url, void* opener);

// Position the session's view, in points, as a DOM rect in the Tauri
// webview's page.
void gv_set_frame(void* session, double x, double y, double width,
                  double height);

// Ignored unless `url` is http or https.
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

// A text of the native dialogs (alert, confirm, prompt, sign-in, leave page,
// resend, permission requests), in the host's language; AppKit doesn't
// translate custom button titles. Keys and their English defaults: ok "OK",
// cancel "Cancel", yes "Yes", no "No", signIn "Sign In", username
// "Username", password "Password", leavePage "Leave Page", stayOnPage "Stay
// on Page", beforeUnloadTitle "Leave this page?", beforeUnloadMessage
// "Information you’ve entered may not be saved.", resend "Resend",
// repostTitle "Resend information?", repostMessage (see geckoview_glue.m),
// allow "Allow", dontAllow "Don’t Allow", cameraAndMicrophoneTitle "Allow
// this site to use your camera and microphone?", cameraTitle "Allow this site
// to use your camera?", microphoneTitle "Allow this site to use your
// microphone?", locationTitle "Allow this site to see your location?".
void gv_set_label(const char* key, const char* value);

// Tell the helper to quit. The host can exit at once: the helper also quits
// when the host is gone.
void gv_quit(void);

#endif
