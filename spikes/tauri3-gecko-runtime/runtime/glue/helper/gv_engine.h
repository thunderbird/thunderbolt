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

// The answer to an app host request: {status, statusText, headers: [[name,
// value]], body (NSData)}; nil fails the request.
typedef void (^GVHostReply)(NSDictionary* response);

// Whether a top-level load may go ahead.
typedef void (^GVLoadReply)(BOOL allow);

@protocol GVEngineDelegate <NSObject>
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
@optional
// App mode only. A request the session's page made to one of the app's
// hosts: {url, method, headers: [[name, value]], body (NSData)}.
- (void)session:(GVEngineSession*)session
    hostRequest:(NSDictionary*)request
          reply:(GVHostReply)reply;
// The session's top document is about to load `uri`, an http or https one (a
// link, a redirect, a script or the host's own load); new windows aren't
// asked.
- (void)session:(GVEngineSession*)session loadRequest:(NSString*)uri reply:(GVLoadReply)reply;
// App mode only. An app page called window.ipc.postMessage(body).
- (void)session:(GVEngineSession*)session message:(NSString*)body url:(NSString*)url;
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
                opener:(GVEngineSession*)opener
            appScripts:(NSDictionary*)appScripts;  // app mode: setScripts's, as {scripts, origins}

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
// App mode only. Scripts each document from one of `origins` runs before its
// own ([{script, mainFrameOnly}]), and those documents get
// window.ipc.postMessage. Applies from the next document on.
- (void)setScripts:(NSArray<NSDictionary*>*)scripts origins:(NSArray<NSString*>*)origins;
// App mode only. Runs `script` in the top document if it is from one of the
// origins given to setScripts.
- (void)eval:(NSString*)script;
- (void)close;
@end

// Web mode: for showing the web. Throwaway private sessions in a profile
// named `profileName` in the temporary directory.
void GVEngineInit(id<GVEngineDelegate> delegate, NSString* profileName);

// App mode: for showing the host's own app. Sessions keep their data in the
// profile at `profilePath`, and Gecko asks the delegate for every request to
// `hosts` (e.g. tauri.localhost) instead of the network. Never show the web
// in an app mode helper: its pages could reach the app's hosts.
void GVEngineInitApp(id<GVEngineDelegate> delegate, NSString* profilePath,
                     NSArray<NSString*>* hosts);

// An assistive app is reading the host's view of a session: build Gecko's
// accessibility tree from now on (once Gecko is up, if it isn't yet).
void GVEngineEnableAccessibility(void);

// If Gecko runs, start its quit, after which Gecko stops NSApp; else NO.
BOOL GVEngineQuitIfRunning(void);

#endif
