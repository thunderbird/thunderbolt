/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The host's side of geckoview_glue.h. Gecko runs in the helper process
// (helper/gv_helper.m, `gecko-helper` next to the host's executable), never
// in this one: the host shows each session's pixels through a CALayerHost
// and sends the helper the session's input. Dialogs and menus show here
// (gv_prompts.m). The helper starts with the first gv_open, and again after
// it crashed, when a session is reloaded or a new one opens.

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <spawn.h>
#import <sys/socket.h>
#import <sys/wait.h>

#import "gv_channel.h"
#import "gv_prompts.h"

#include "geckoview_glue.h"


// The private Core Animation API WebKit and Chromium use to show another
// process's layers.
@interface CALayerHost : CALayer
@property uint32_t contextId;
@end

static gv_event_fn gOnEvent;
static NSString* gProfileName;
static GVChannel* gChannel;  // nil while the helper isn't running
static NSInteger gLastSessionId;

@class GVHostSession;
static NSMutableDictionary<NSNumber*, GVHostSession*>* gSessions;  // by id, live ones
static NSCursor* gCursor;

static void Send(NSDictionary* message);
static void StartHelperIfNeeded(void);

// MARK: - Views

// Shows one session's Gecko content, and takes its input.
@interface GVRemoteView : NSView
@property(nonatomic, weak) GVHostSession* session;
@property(nonatomic, strong) CALayerHost* layerHost;
@end

// Holds one session's view over the host's content: the host shows and hides
// it. Clicks pass through everywhere but the session's view.
@interface GVContainerView : NSView
@end

@implementation GVContainerView
- (NSView*)hitTest:(NSPoint)point {
  NSView* hit = [super hitTest:point];
  return hit == self ? nil : hit;
}
@end

@interface GVHostSession : NSObject
@property(nonatomic) NSInteger sessionId;
@property(nonatomic, weak) NSView* webview;  // Tauri's WKWebView
@property(nonatomic, weak) NSWindow* hostWindow;
@property(nonatomic) NSRect frame;  // DOM rect
@property(nonatomic) BOOL hasFrame;
@property(nonatomic, strong) GVContainerView* container;
@property(nonatomic, strong) GVRemoteView* remote;
@property(nonatomic, copy) NSString* url;  // the last location, to reopen after a crash
@property(nonatomic) BOOL live;            // open in the running helper
@end

@implementation GVHostSession

- (void)emit:(const char*)type value:(NSString*)value {
  if (gOnEvent) {
    gOnEvent((__bridge void*)self, type, (value ?: @"").UTF8String);
  }
}

// The session's view in the container, from its DOM rect. The webview runs
// under the title bar and WebKit insets the page by the safe area, so DOM
// y=0 is the inset's bottom edge.
- (NSRect)viewFrame {
  NSView* webview = self.webview;
  if (!self.hasFrame || !webview) {
    return self.container.bounds;
  }
  NSRect frame = self.frame;
  CGFloat top = frame.origin.y + webview.safeAreaInsets.top;
  CGFloat webviewY =
      webview.isFlipped ? top : webview.bounds.size.height - top - frame.size.height;
  NSRect inWebview = NSMakeRect(frame.origin.x, webviewY, frame.size.width, frame.size.height);
  return [webview convertRect:inWebview toView:self.container];
}

- (NSArray<NSNumber*>*)screenFrame {
  NSRect inWindow = [self.remote convertRect:self.remote.bounds toView:nil];
  NSRect onScreen = [self.hostWindow convertRectToScreen:inWindow];
  return @[ @(onScreen.origin.x), @(onScreen.origin.y), @(onScreen.size.width),
            @(onScreen.size.height) ];
}

- (void)applyFrame {
  self.remote.frame = [self viewFrame];
  if (self.live) {
    Send(@{@"op" : @"frame", @"session" : @(self.sessionId), @"screenFrame" : self.screenFrame});
  }
}

- (void)openInHelper:(GVHostSession*)opener fromPage:(BOOL)fromPage {
  StartHelperIfNeeded();
  self.live = YES;
  gSessions[@(self.sessionId)] = self;
  NSMutableDictionary* message = [@{
    @"op" : @"open",
    @"session" : @(self.sessionId),
    @"url" : self.url,
    @"fromPage" : @(fromPage),
    @"screenFrame" : self.screenFrame,
  } mutableCopy];
  if (opener.live) {
    message[@"opener"] = @(opener.sessionId);
  }
  Send(message);
}

- (void)send:(NSString*)op {
  if (self.live) {
    Send(@{@"op" : op, @"session" : @(self.sessionId)});
  }
}

- (void)showLayer:(uint32_t)contextId {
  [self.remote.layerHost removeFromSuperlayer];
  CALayerHost* layerHost = [CALayerHost new];
  layerHost.contextId = contextId;
  layerHost.anchorPoint = CGPointZero;
  layerHost.position = CGPointZero;
  self.remote.layerHost = layerHost;
  [self.remote.layer addSublayer:layerHost];
}

// The helper is gone: what it showed goes with it.
- (void)helperDied {
  self.live = NO;
  [self.remote.layerHost removeFromSuperlayer];
  self.remote.layerHost = nil;
  [self emit:"crash" value:nil];
}
@end

@implementation GVRemoteView

- (instancetype)initWithFrame:(NSRect)frame {
  if ((self = [super initWithFrame:frame])) {
    self.wantsLayer = YES;
    [self addTrackingArea:[[NSTrackingArea alloc]
                              initWithRect:NSZeroRect
                                   options:NSTrackingMouseMoved | NSTrackingMouseEnteredAndExited |
                                           NSTrackingCursorUpdate | NSTrackingActiveInActiveApp |
                                           NSTrackingInVisibleRect
                                     owner:self
                                  userInfo:nil]];
  }
  return self;
}

- (BOOL)isFlipped {
  return YES;  // Gecko's coordinates: from the top left
}

- (BOOL)acceptsFirstResponder {
  return YES;
}

- (BOOL)acceptsFirstMouse:(NSEvent* __unused)event {
  return YES;
}

- (void)sendFocus:(BOOL)focused {
  GVHostSession* session = self.session;
  if (session.live) {
    Send(@{@"op" : @"focus", @"session" : @(session.sessionId), @"focused" : @(focused)});
  }
}

- (BOOL)becomeFirstResponder {
  [self sendFocus:self.window.isKeyWindow];
  return YES;
}

- (BOOL)resignFirstResponder {
  [self sendFocus:NO];
  return YES;
}

- (void)viewDidMoveToWindow {
  NSNotificationCenter* center = NSNotificationCenter.defaultCenter;
  [center removeObserver:self];
  if (!self.window) {
    return;
  }
  for (NSNotificationName name in @[ NSWindowDidBecomeKeyNotification,
                                     NSWindowDidResignKeyNotification ]) {
    [center addObserver:self selector:@selector(windowKeyChanged:) name:name object:self.window];
  }
  for (NSNotificationName name in @[ NSWindowDidMoveNotification,
                                     NSWindowDidResizeNotification,
                                     NSWindowDidChangeScreenNotification ]) {
    [center addObserver:self selector:@selector(windowMoved:) name:name object:self.window];
  }
}

- (void)windowKeyChanged:(NSNotification* __unused)notification {
  if (self.window.firstResponder == self) {
    [self sendFocus:self.window.isKeyWindow];
  }
}

- (void)windowMoved:(NSNotification* __unused)notification {
  [self.session applyFrame];
}

// MARK: Pointer

- (void)sendMouse:(NSEvent*)event kind:(NSString*)kind {
  GVHostSession* session = self.session;
  if (!session.live) {
    return;
  }
  NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
  BOOL hasButton = event.type != NSEventTypeMouseEntered && event.type != NSEventTypeMouseExited &&
                   event.type != NSEventTypeMouseMoved;
  Send(@{
    @"op" : @"mouse",
    @"session" : @(session.sessionId),
    @"kind" : kind,
    @"button" : @(hasButton ? event.buttonNumber : 0),
    @"x" : @(point.x),
    @"y" : @(point.y),
    @"clicks" : @(hasButton ? event.clickCount : 0),
    @"modifiers" : @(event.modifierFlags),
    @"pressure" : @(hasButton ? event.pressure : 0),
  });
}

- (void)mouseDown:(NSEvent*)event {
  [self.window makeFirstResponder:self];
  [self sendMouse:event kind:@"down"];
}

- (void)mouseUp:(NSEvent*)event {
  [self sendMouse:event kind:@"up"];
}

- (void)mouseDragged:(NSEvent*)event {
  [self sendMouse:event kind:@"dragged"];
}

- (void)rightMouseDown:(NSEvent*)event {
  [self.window makeFirstResponder:self];
  [self sendMouse:event kind:@"down"];
}

- (void)rightMouseUp:(NSEvent*)event {
  [self sendMouse:event kind:@"up"];
}

- (void)rightMouseDragged:(NSEvent*)event {
  [self sendMouse:event kind:@"dragged"];
}

- (void)otherMouseDown:(NSEvent*)event {
  [self sendMouse:event kind:@"down"];
}

- (void)otherMouseUp:(NSEvent*)event {
  [self sendMouse:event kind:@"up"];
}

- (void)otherMouseDragged:(NSEvent*)event {
  [self sendMouse:event kind:@"dragged"];
}

- (void)mouseMoved:(NSEvent*)event {
  [self sendMouse:event kind:@"moved"];
}

- (void)mouseEntered:(NSEvent*)event {
  [self sendMouse:event kind:@"entered"];
}

- (void)mouseExited:(NSEvent*)event {
  [self sendMouse:event kind:@"exited"];
}

- (void)cursorUpdate:(NSEvent* __unused)event {
  [gCursor ?: NSCursor.arrowCursor set];
}

// The page's menu is GeckoView:ContextMenu's, not AppKit's.
- (NSMenu*)menuForEvent:(NSEvent* __unused)event {
  return nil;
}

- (void)scrollWheel:(NSEvent*)event {
  [self sendEvent:event op:@"scroll"];
}

// MARK: Keyboard

- (void)sendEvent:(NSEvent*)event op:(NSString*)op {
  GVHostSession* session = self.session;
  CGEventRef cgEvent = event.CGEvent;
  if (!session.live || !cgEvent) {
    return;
  }
  NSData* data = CFBridgingRelease(CGEventCreateData(NULL, cgEvent));
  Send(@{@"op" : op, @"session" : @(session.sessionId), @"event" : data});
}

- (void)keyDown:(NSEvent*)event {
  [self sendEvent:event op:@"key"];
}

- (void)keyUp:(NSEvent*)event {
  [self sendEvent:event op:@"key"];
}

- (void)flagsChanged:(NSEvent*)event {
  [self sendEvent:event op:@"key"];
}

// The host's Edit menu takes Command-C and the like before any view sees
// them, and sends its action here. Gecko's view has the same actions.
- (void)sendEdit:(SEL)action {
  GVHostSession* session = self.session;
  if (session.live) {
    Send(@{
      @"op" : @"edit",
      @"session" : @(session.sessionId),
      @"action" : NSStringFromSelector(action),
    });
  }
}

- (void)copy:(id __unused)sender {
  [self sendEdit:_cmd];
}

- (void)cut:(id __unused)sender {
  [self sendEdit:_cmd];
}

- (void)paste:(id __unused)sender {
  [self sendEdit:_cmd];
}

- (void)delete:(id __unused)sender {
  [self sendEdit:_cmd];
}

- (void)selectAll:(id __unused)sender {
  [self sendEdit:_cmd];
}

// Gecko has no undo: or redo: action, only their shortcuts.
- (void)forwardMenuShortcut {
  NSEvent* event = NSApp.currentEvent;
  if (event.type == NSEventTypeKeyDown) {
    [self sendEvent:event op:@"key"];
  }
}

- (void)undo:(id __unused)sender {
  [self forwardMenuShortcut];
}

- (void)redo:(id __unused)sender {
  [self forwardMenuShortcut];
}

- (BOOL)validateMenuItem:(NSMenuItem* __unused)item {
  return YES;
}
@end

// MARK: - Helper process

static NSCursor* CursorFrom(NSDictionary* message) {
  NSString* name = message[@"name"];
  if (name) {
    // The names helper/gv_helper.m reports.
    NSDictionary<NSString*, NSCursor*>* standard = @{
      @"arrow" : NSCursor.arrowCursor,
      @"iBeam" : NSCursor.IBeamCursor,
      @"pointingHand" : NSCursor.pointingHandCursor,
      @"crosshair" : NSCursor.crosshairCursor,
      @"closedHand" : NSCursor.closedHandCursor,
      @"openHand" : NSCursor.openHandCursor,
      @"resizeLeftRight" : NSCursor.resizeLeftRightCursor,
      @"resizeUpDown" : NSCursor.resizeUpDownCursor,
      @"operationNotAllowed" : NSCursor.operationNotAllowedCursor,
      @"dragCopy" : NSCursor.dragCopyCursor,
      @"dragLink" : NSCursor.dragLinkCursor,
      @"contextualMenu" : NSCursor.contextualMenuCursor,
      @"iBeamVertical" : NSCursor.IBeamCursorForVerticalLayout,
    };
    return standard[name] ?: NSCursor.arrowCursor;
  }
  NSImage* image = [[NSImage alloc] initWithData:message[@"image"]];
  NSPoint hotSpot = NSMakePoint([message[@"hotSpotX"] doubleValue], [message[@"hotSpotY"] doubleValue]);
  return image ? [[NSCursor alloc] initWithImage:image hotSpot:hotSpot] : NSCursor.arrowCursor;
}

static void HandleFromHelper(NSDictionary* message) {
  NSString* op = message[@"op"];
  if ([op isEqualToString:@"cursor"]) {
    gCursor = CursorFrom(message);
    for (GVHostSession* session in gSessions.allValues) {
      GVRemoteView* remote = session.remote;
      NSPoint pointer = [remote convertPoint:remote.window.mouseLocationOutsideOfEventStream
                                    fromView:nil];
      if (!remote.hiddenOrHasHiddenAncestor && NSPointInRect(pointer, remote.bounds)) {
        [gCursor set];
        break;
      }
    }
    return;
  }
  if ([op isEqualToString:@"promptDismiss"]) {
    GVDismissPrompt(message[@"promptId"]);
    return;
  }
  if ([op isEqualToString:@"event"] && !message[@"session"]) {
    if (gOnEvent) {
      gOnEvent(NULL, [message[@"type"] UTF8String], [message[@"value"] UTF8String]);
    }
    return;
  }
  GVHostSession* session = gSessions[message[@"session"]];
  if (!session) {
    return;
  }
  if ([op isEqualToString:@"event"]) {
    NSString* type = message[@"type"];
    if ([type isEqualToString:@"location"]) {
      session.url = message[@"value"];
    }
    [session emit:type.UTF8String value:message[@"value"]];
  } else if ([op isEqualToString:@"layer"]) {
    [session showLayer:[message[@"contextId"] unsignedIntValue]];
  } else if ([op isEqualToString:@"linkMenu"]) {
    __weak GVHostSession* weakSession = session;
    NSString* uri = message[@"uri"];
    GVShowLinkMenu(uri, ^{
      [weakSession emit:"newtab" value:uri];
    });
  } else if ([op isEqualToString:@"prompt"]) {
    NSDictionary* prompt = [NSJSONSerialization JSONObjectWithData:message[@"prompt"]
                                                           options:0
                                                             error:nil];
    NSString* promptId = message[@"promptId"];
    GVChannel* channel = gChannel;
    GVShowPrompt(prompt, session.hostWindow, ^(id result) {
      if (channel != gChannel) {
        return;  // the helper that asked is gone
      }
      NSMutableDictionary* reply = [@{@"op" : @"promptReply", @"promptId" : promptId} mutableCopy];
      if (result) {
        reply[@"result"] = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
      }
      Send(reply);
    });
  }
}

static void HelperDied(void) {
  gChannel = nil;
  gCursor = nil;
  NSArray<GVHostSession*>* sessions = gSessions.allValues;
  [gSessions removeAllObjects];
  for (GVHostSession* session in sessions) {
    [session helperDied];
  }
}

/// The host's environment, cut down to what Gecko needs. Anything else could
/// carry the host's secrets into Gecko, or switch off its sandboxes
/// (MOZ_DISABLE_CONTENT_SANDBOX and friends).
static NSArray<NSString*>* HelperEnvironment(void) {
  static NSSet<NSString*>* allowed;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    allowed = [NSSet setWithArray:@[
      @"HOME", @"USER", @"LOGNAME", @"SHELL", @"PATH", @"TMPDIR", @"LANG",
      @"__CF_USER_TEXT_ENCODING"
    ]];
  });
  NSMutableArray<NSString*>* environment = [NSMutableArray array];
  [NSProcessInfo.processInfo.environment
      enumerateKeysAndObjectsUsingBlock:^(NSString* name, NSString* value, BOOL* stop) {
        if ([allowed containsObject:name] || [name hasPrefix:@"LC_"]) {
          [environment addObject:[NSString stringWithFormat:@"%@=%@", name, value]];
        }
      }];
  return environment;
}

static void StartHelperIfNeeded(void) {
  if (gChannel) {
    return;
  }
  int fds[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) != 0) {
    NSLog(@"[host] socketpair failed: %s", strerror(errno));
    abort();
  }
  NSString* dir = NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent;
  NSString* helper = [dir stringByAppendingPathComponent:@"gecko-helper"];

  // The helper gets its end of the socket and stdio; no other descriptor of
  // the host leaks into it.
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, fds[1], kGVChannelFD);
  for (int fd = 0; fd <= 2; fd++) {
    posix_spawn_file_actions_addinherit_np(&actions, fd);
  }
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_CLOEXEC_DEFAULT);

  char* argv[] = {(char*)helper.fileSystemRepresentation,
                  (char*)gProfileName.fileSystemRepresentation, NULL};
  NSArray<NSString*>* environment = HelperEnvironment();
  char* envp[environment.count + 1];
  for (NSUInteger i = 0; i < environment.count; i++) {
    envp[i] = (char*)environment[i].UTF8String;
  }
  envp[environment.count] = NULL;
  pid_t pid;
  int error = posix_spawn(&pid, argv[0], &actions, &attributes, argv, envp);
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);
  close(fds[1]);
  if (error) {
    NSLog(@"[host] couldn't start %@: %s", helper, strerror(error));
    abort();
  }

  __block GVChannel* channel;
  channel = [[GVChannel alloc] initWithFD:fds[0]
      onMessage:^(NSDictionary* message) {
        if (channel == gChannel) {
          HandleFromHelper(message);
        }
      }
      onClose:^{
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
          waitpid(pid, NULL, 0);
        });
        if (channel == gChannel) {
          HelperDied();
        }
        channel = nil;
      }];
  gChannel = channel;
}

static void Send(NSDictionary* message) {
  [gChannel send:message];
}

// MARK: - API

void gv_init(gv_event_fn on_event, const char* profile_name) {
  gOnEvent = on_event;
  gProfileName = @(profile_name);
  gSessions = [NSMutableDictionary dictionary];
}

/// Tauri's WKWebView under `root`, falling back to `root` itself.
static NSView* FindWebView(NSView* root) {
  NSMutableArray<NSView*>* queue = [NSMutableArray arrayWithObject:root];
  while (queue.count) {
    NSView* view = queue.firstObject;
    [queue removeObjectAtIndex:0];
    if ([view isKindOfClass:NSClassFromString(@"WKWebView")]) {
      return view;
    }
    [queue addObjectsFromArray:view.subviews];
  }
  return root;
}

void* gv_open(void* ns_window, const char* url, void* opener, int from_page) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  GVHostSession* session = [GVHostSession new];
  session.sessionId = ++gLastSessionId;
  session.hostWindow = window;
  session.webview = FindWebView(window.contentView);
  session.url = @(url);

  NSView* content = window.contentView;
  session.container = [[GVContainerView alloc] initWithFrame:content.bounds];
  session.container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  session.remote = [[GVRemoteView alloc] initWithFrame:session.container.bounds];
  session.remote.session = session;
  [session.container addSubview:session.remote];
  [content addSubview:session.container positioned:NSWindowAbove relativeTo:nil];
  session.remote.frame = [session viewFrame];

  [session openInHelper:(__bridge GVHostSession*)opener fromPage:from_page != 0];
  return (__bridge_retained void*)session;
}

void gv_set_frame(void* handle, double x, double y, double width, double height) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  session.frame = NSMakeRect(x, y, width, height);
  session.hasFrame = YES;
  [session applyFrame];
}

void gv_load(void* handle, const char* url) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  session.url = @(url);
  if (!session.live) {
    [session openInHelper:nil fromPage:NO];
    return;
  }
  Send(@{@"op" : @"load", @"session" : @(session.sessionId), @"url" : session.url});
}

void gv_set_hidden(void* handle, int hidden) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  session.container.hidden = hidden != 0;
  if (hidden && session.remote.window.firstResponder == session.remote) {
    [session.remote.window makeFirstResponder:nil];
  }
}

void gv_go_back(void* handle) {
  [(__bridge GVHostSession*)handle send:@"back"];
}

void gv_go_forward(void* handle) {
  [(__bridge GVHostSession*)handle send:@"forward"];
}

// Reloading a session whose helper crashed opens it again, in a new helper.
void gv_reload(void* handle) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  if (!session.live) {
    [session openInHelper:nil fromPage:NO];
    return;
  }
  [session send:@"reload"];
}

void gv_stop(void* handle) {
  [(__bridge GVHostSession*)handle send:@"stop"];
}

void gv_close(void* handle) {
  GVHostSession* session = (__bridge_transfer GVHostSession*)handle;
  [session send:@"close"];
  session.live = NO;
  [gSessions removeObjectForKey:@(session.sessionId)];
  [session.container removeFromSuperview];
}

// The helper quits when asked, and on its own when the host's end of the
// socket closes, so the host never waits for it.
void gv_quit(void) {
  Send(@{@"op" : @"quit"});
}
