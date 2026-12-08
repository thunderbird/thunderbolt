/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The host's side of GeckoView's dialogs, <select> menus and the link menu:
// the helper only draws page content, so whatever the user answers shows in
// the host's window.

#ifndef gv_prompts_h
#define gv_prompts_h

#import <AppKit/AppKit.h>

// Shows `prompt` (GeckoView:Prompt's "prompt": alert, button, text, auth,
// beforeUnload, repost, choice or file; or the helper's own "permission") as
// a sheet on `window`, or a <select> as a menu at the pointer, and calls
// `reply` once with Gecko's answer, nil when dismissed. Shown from the run
// loop, never inside the caller.
void GVShowPrompt(NSDictionary* prompt, NSWindow* window, void (^reply)(id result));

// Closes a prompt Gecko took back, replying nil.
void GVDismissPrompt(NSString* promptId);

// The link menu at the pointer: Open Link in New Tab and Copy Link.
void GVShowLinkMenu(NSString* uri, void (^openInNewTab)(void));

#endif
