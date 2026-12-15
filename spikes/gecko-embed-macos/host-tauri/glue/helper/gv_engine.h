/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// GeckoView for macOS in the helper process: starts Gecko, runs its sessions
// and answers GeckoView's messages. It draws no UI of its own; whatever the
// user sees or answers (dialogs, <select>, the link menu) goes through the
// delegate to the host, which shows it.

#ifndef gv_engine_h
#define gv_engine_h

#import <AppKit/AppKit.h>

@class GVEngineSession;

// The reply to a prompt; nil dismisses it.
typedef void (^GVPromptReply)(id result);

@protocol GVEngineDelegate
// type and value as geckoview_glue.h's gv_event_fn; session is nil for "ready".
- (void)session:(GVEngineSession*)session event:(NSString*)type value:(NSString*)value;
// A dialog or <select> (GeckoView:Prompt's "prompt"), for the host to show.
- (void)session:(GVEngineSession*)session
         prompt:(NSDictionary*)prompt
          reply:(GVPromptReply)reply;
// Gecko took a prompt back (navigation, the <select> lost focus).
- (void)dismissPrompt:(NSString*)promptId;
- (void)session:(GVEngineSession*)session linkMenu:(NSString*)uri;
// Gecko embedded the session's ChildView in its parent view.
- (void)sessionDidEmbed:(GVEngineSession*)session;
@end

@interface GVEngineSession : NSObject
@property(nonatomic, readonly) NSView* geckoView;  // Gecko's ChildView, once embedded
@property(nonatomic, readonly) NSInteger hostId;   // the host's session number

// Opens a session whose view goes into `parent` (a view in a window of this
// process) once Gecko is ready; the first call starts Gecko. `opener` as
// geckoview_glue.h's gv_open. With Gecko running, the view is embedded and the
// delegate told before this returns, so the session needs `hostId` from the start.
+ (instancetype)openIn:(NSView*)parent
                hostId:(NSInteger)hostId
                   url:(NSString*)url
                opener:(GVEngineSession*)opener;

// The view's frame in `parent`.
- (void)setFrame:(NSRect)frame;
- (void)load:(NSString*)url;
- (void)goBack;
- (void)goForward;
- (void)reload;
- (void)stop;
// An inactive session stops painting and running animations, like a
// background tab; sessions start active.
- (void)setActive:(BOOL)active;
- (void)close;
@end

void GVEngineInit(id<GVEngineDelegate> delegate, NSString* profileName);

// If Gecko runs, start its quit, after which Gecko stops NSApp; else NO.
BOOL GVEngineQuitIfRunning(void);

#endif
