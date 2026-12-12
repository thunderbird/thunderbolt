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

#include <stddef.h>
#include <stdint.h>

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

// MARK: App mode: the host's own app in Gecko (a Tauri runtime)

// A request the session's page made to one of the app's hosts. headers_json
// is [[name, value], ...]; the body is body_length bytes (0 without one), valid
// only during the call. Answer with gv_host_reply(request_id), from the main
// thread.
typedef void (*gv_host_request_fn)(void* session, const char* request_id, const char* url,
                                   const char* method, const char* headers_json,
                                   const uint8_t* body, size_t body_length);
// A page of the app called window.ipc.postMessage(body); url is its address.
typedef void (*gv_message_fn)(void* session, const char* body, const char* url);
// The session's top document is about to load url, an http or https one (a
// link, a redirect, a script or gv_load); nonzero lets it. Asked for the sessions of both helpers;
// without one, every load goes ahead. New windows aren't asked: they arrive as
// "newtab" events.
typedef int (*gv_navigation_fn)(void* session, const char* url);

// Set up the app helper, a second Gecko process beside gv_init's web helper,
// for the host's own app. It keeps its data in the profile at profile_path,
// and Gecko asks on_host_request for every request to `hosts`
// (comma-separated, e.g. "tauri.localhost,ipc.localhost") instead of the
// network. Show the web in gv_open sessions, never in gv_open_app ones: their
// pages could reach the app's hosts. The two helpers start, crash and restart
// independently, and only the app helper's sessions reach on_host_request and
// on_message.
void gv_init_app(gv_event_fn on_event, gv_host_request_fn on_host_request,
                 gv_message_fn on_message, gv_navigation_fn on_navigation,
                 const char* profile_path, const char* hosts);

// Open a session filling ns_window's content view. scripts_json is
// {"scripts": [{"script": ..., "mainFrameOnly": bool}], "origins": [...]}:
// every document from one of `origins` (e.g. "https://tauri.localhost") runs
// the scripts before its own and gets window.ipc.postMessage.
void* gv_open_app(void* ns_window, const char* url, const char* scripts_json);

// Replace the session's scripts, from its next document on.
void gv_set_scripts(void* session, const char* scripts_json);

// Run `script` in the session's top document if it is from one of its origins.
void gv_eval(void* session, const char* script);

// Answer a gv_host_request_fn. status 0 fails the request; headers_json as
// the request's.
void gv_host_reply(const char* request_id, int status, const char* headers_json,
                   const uint8_t* body, size_t body_length);

// Start a native window drag (a data-tauri-drag-region press) from the
// left mouse-down a Gecko view in `ns_window` received, if the button is
// still held. Returns 0 when there is no such press.
int gv_start_window_drag(void* ns_window);

// Tell the helpers to quit. The host can exit at once: they also quit when
// the host is gone.
void gv_quit(void);

#endif
