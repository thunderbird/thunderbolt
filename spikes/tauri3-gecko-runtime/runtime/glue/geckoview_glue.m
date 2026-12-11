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
#import "gv_remote_accessibility.h"

// Private libsystem call (Chromium and Gecko's base::LaunchApp use it): the
// child becomes responsible for itself, for privacy prompts and permissions.
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t* attrs, int disclaim);

#include "geckoview_glue.h"


// The private Core Animation API WebKit and Chromium use to show another
// process's layers.
@interface CALayerHost : CALayer
@property uint32_t contextId;
@end

static gv_event_fn gOnEvent;
static gv_host_request_fn gOnHostRequest;
static gv_message_fn gOnMessage;
static gv_navigation_fn gOnNavigation;
static NSInteger gLastSessionId;
static NSCursor* gCursor;

@class GVHostSession;

// One Gecko helper process and its sessions. The web helper (gv_init) runs
// pages from the web in a private profile; the app helper (gv_init_app) runs
// the app's own pages, with a persistent profile, the app's hosts and IPC.
// Each has its own connection, starts with its first session and crashes on
// its own, so both can run at once and a page in one never reaches the other.
@interface GVHelper : NSObject
@property(nonatomic, readonly) BOOL app;
@property(nonatomic, readonly, copy) NSArray<NSString*>* arguments;  // after the executable
@property(nonatomic, strong) GVChannel* channel;  // nil while it isn't running
@property(nonatomic, readonly) NSMutableDictionary<NSNumber*, GVHostSession*>* sessions;  // live, by id
- (instancetype)initApp:(BOOL)app arguments:(NSArray<NSString*>*)arguments;
- (void)startIfNeeded;
- (void)send:(NSDictionary*)message;
// An assistive app reads one of the helper's sessions: Gecko should build its
// accessibility tree. Once per helper process.
- (void)wantAccessibility;
@end

static GVHelper* gWebHelper;
static GVHelper* gAppHelper;

/// Whether `url` is a web address: the only kind the host loads in Gecko.
static BOOL IsWebURL(NSString* url) {
  NSString* scheme = [NSURL URLWithString:url].scheme.lowercaseString;
  return [scheme isEqualToString:@"https"] || [scheme isEqualToString:@"http"];
}

// MARK: - Views

// Shows one session's Gecko content, and takes its input.
@interface GVRemoteView : NSView
@property(nonatomic, weak) GVHostSession* session;
@property(nonatomic, strong) CALayerHost* layerHost;
// Gecko's accessibility tree in the helper, listed as this view's child.
@property(nonatomic, strong) NSAccessibilityRemoteUIElement* remoteAccessibility;
@end

// The last left mouse-down a Gecko view got, until its mouse-up: where a
// window drag a drag region asks for starts (gv_start_window_drag).
static NSEvent* gLastMouseDown;
static __weak GVRemoteView* gLastMouseDownView;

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
@property(nonatomic, strong) GVHelper* helper;  // the process it opens in
@property(nonatomic, weak) NSView* webview;  // Tauri's WKWebView
@property(nonatomic, weak) NSWindow* hostWindow;
@property(nonatomic) NSRect frame;  // DOM rect
@property(nonatomic) BOOL hasFrame;
@property(nonatomic, strong) GVContainerView* container;
@property(nonatomic, strong) GVRemoteView* remote;
@property(nonatomic, copy) NSString* url;  // the last location, to reopen after a crash
@property(nonatomic) BOOL live;            // open in the running helper
@property(nonatomic) BOOL hidden;          // hidden, so Gecko treats it as a background tab
// The ids of the session's dialogs still on screen, closed with the session.
@property(nonatomic, strong) NSMutableSet<NSString*>* openPrompts;
// App mode: {scripts, origins}, sent with every open so a reopened session
// keeps them.
@property(nonatomic, copy) NSDictionary* appScripts;
@end

@implementation GVHostSession

- (void)emit:(const char*)type value:(NSString*)value {
  if (gOnEvent) {
    gOnEvent((__bridge void*)self, type, (value ?: @"").UTF8String);
  }
}

// The session's view in the container, from its DOM rect. Inside a WKWebView
// that runs under the title bar, WebKit insets the page by the safe area, so
// DOM y=0 is the inset's bottom edge. Without one (every Gecko webview, whose
// rect is in window content coordinates) the safe area is the title bar of a
// full-size content view, which an overlay title bar wants the page under.
- (NSRect)viewFrame {
  NSView* webview = self.webview;
  if (!self.hasFrame || !webview) {
    return self.container.bounds;
  }
  NSRect frame = self.frame;
  BOOL webKitInsets = [webview isKindOfClass:NSClassFromString(@"WKWebView")];
  CGFloat top = frame.origin.y + (webKitInsets ? webview.safeAreaInsets.top : 0);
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
    [self.helper
        send:@{@"op" : @"frame", @"session" : @(self.sessionId), @"screenFrame" : self.screenFrame}];
  }
}

// The light or dark appearance of the session's view, which follows its
// window's (Tauri's set_theme) and otherwise the system's. Gecko takes its
// light/dark look from its own process, so the helper adopts this.
- (NSAppearanceName)appearanceName {
  NSView* view = self.remote ?: self.container;
  return [view.effectiveAppearance
      bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]];
}

- (void)sendAppearance {
  if (self.live) {
    [self.helper send:@{@"op" : @"appearance", @"appearance" : self.appearanceName}];
  }
}

- (void)openInHelper:(GVHostSession*)opener {
  [self.helper startIfNeeded];
  self.live = YES;
  self.helper.sessions[@(self.sessionId)] = self;
  NSMutableDictionary* message = [@{
    @"op" : @"open",
    @"session" : @(self.sessionId),
    @"url" : self.url,
    @"screenFrame" : self.screenFrame,
    @"active" : @(!self.hidden),
    @"appearance" : self.appearanceName,
  } mutableCopy];
  // An opener in the other helper is a page Gecko can't link this one to.
  if (opener.live && opener.helper == self.helper) {
    message[@"opener"] = @(opener.sessionId);
  }
  if (self.appScripts) {
    message[@"appScripts"] = self.appScripts;
  }
  [self.helper send:message];
}

- (void)send:(NSString*)op {
  if (self.live) {
    [self.helper send:@{@"op" : op, @"session" : @(self.sessionId)}];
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

// Closes the session's dialogs: nothing is left to answer them.
- (void)dismissPrompts {
  for (NSString* promptId in [self.openPrompts copy]) {
    GVDismissPrompt(promptId);
  }
}

// The helper is gone: what it showed goes with it.
- (void)helperDied {
  self.live = NO;
  [self dismissPrompts];
  [self.remote.layerHost removeFromSuperlayer];
  self.remote.layerHost = nil;
  self.remote.remoteAccessibility = nil;
  [self emit:"crash" value:nil];
}
@end

@implementation GVRemoteView

- (instancetype)initWithFrame:(NSRect)frame {
  if ((self = [super initWithFrame:frame])) {
    self.wantsLayer = YES;
    // The helper's layers stay inside the session's view: it can't paint over
    // the rest of the window, such as the address bar or the chat.
    self.layer.masksToBounds = YES;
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
    [session.helper send:@{@"op" : @"focus", @"session" : @(session.sessionId), @"focused" : @(focused)}];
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

- (void)viewDidChangeEffectiveAppearance {
  [super viewDidChangeEffectiveAppearance];
  [self.session sendAppearance];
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
  [session.helper send:@{
    @"op" : @"mouse",
    @"session" : @(session.sessionId),
    @"kind" : kind,
    @"button" : @(hasButton ? event.buttonNumber : 0),
    @"x" : @(point.x),
    @"y" : @(point.y),
    @"clicks" : @(hasButton ? event.clickCount : 0),
    @"modifiers" : @(event.modifierFlags),
    @"pressure" : @(hasButton ? event.pressure : 0),
  }];
}

- (void)mouseDown:(NSEvent*)event {
  [self.window makeFirstResponder:self];
  gLastMouseDown = event;
  gLastMouseDownView = self;
  [self sendMouse:event kind:@"down"];
}

- (void)mouseUp:(NSEvent*)event {
  gLastMouseDown = nil;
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
  [session.helper send:@{@"op" : op, @"session" : @(session.sessionId), @"event" : data}];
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
    [session.helper send:@{
      @"op" : @"edit",
      @"session" : @(session.sessionId),
      @"action" : NSStringFromSelector(action),
    }];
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

// MARK: Accessibility

// The helper's token names the element AppKit forwards to; one naming some
// other process's element would only show that element here.
- (void)showRemoteAccessibility:(NSData*)token {
  NSAccessibilityRemoteUIElement* remote =
      [[NSAccessibilityRemoteUIElement alloc] initWithRemoteToken:token];
  remote.windowUIElement = self.window;
  remote.topLevelUIElement = self.window;
  self.remoteAccessibility = remote;
  NSAccessibilityPostNotification(self, NSAccessibilityLayoutChangedNotification);
}

- (NSAccessibilityRole)accessibilityRole {
  return NSAccessibilityGroupRole;
}

// Each of these means an assistive app is looking, which Gecko needs told.
- (NSArray*)accessibilityChildren {
  [self.session.helper wantAccessibility];
  return self.remoteAccessibility ? @[ self.remoteAccessibility ] : @[];
}

- (id)accessibilityHitTest:(NSPoint)point {
  [self.session.helper wantAccessibility];
  return [self.remoteAccessibility accessibilityHitTest:point] ?: self;
}

- (id)accessibilityFocusedUIElement {
  [self.session.helper wantAccessibility];
  return [self.remoteAccessibility accessibilityFocusedUIElement] ?: self;
}
@end

// MARK: - Helper process

// The helper is untrusted: every field it sends is checked for its type, and a
// message that doesn't fit means the helper is broken or compromised.

static NSString* StringField(NSDictionary* message, NSString* key) {
  id value = message[key];
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static NSNumber* NumberField(NSDictionary* message, NSString* key) {
  id value = message[key];
  return [value isKindOfClass:NSNumber.class] ? value : nil;
}

static NSData* DataField(NSDictionary* message, NSString* key) {
  id value = message[key];
  return [value isKindOfClass:NSData.class] ? value : nil;
}

static NSCursor* StandardCursor(NSString* name) {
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
  return standard[name];
}

/// A page's own cursor, from raw pixels: the host never hands the helper's
/// bytes to an image decoder, whose parsers would be an easy way in.
static NSCursor* PixelCursor(NSDictionary* message) {
  NSData* pixels = DataField(message, @"pixels");
  NSInteger width = NumberField(message, @"width").integerValue;
  NSInteger height = NumberField(message, @"height").integerValue;
  double pointWidth = NumberField(message, @"pointWidth").doubleValue;
  double pointHeight = NumberField(message, @"pointHeight").doubleValue;
  double hotSpotX = NumberField(message, @"hotSpotX").doubleValue;
  double hotSpotY = NumberField(message, @"hotSpotY").doubleValue;
  if (!pixels || width < 1 || height < 1 || width > kGVMaxCursorPixels ||
      height > kGVMaxCursorPixels || (NSInteger)pixels.length != width * height * 4 ||
      !(pointWidth > 0 && pointWidth <= kGVMaxCursorPixels) ||
      !(pointHeight > 0 && pointHeight <= kGVMaxCursorPixels) ||
      !(hotSpotX >= 0 && hotSpotX <= pointWidth) || !(hotSpotY >= 0 && hotSpotY <= pointHeight)) {
    return nil;
  }
  NSBitmapImageRep* bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
                                                                     pixelsWide:width
                                                                     pixelsHigh:height
                                                                  bitsPerSample:8
                                                                samplesPerPixel:4
                                                                       hasAlpha:YES
                                                                       isPlanar:NO
                                                                 colorSpaceName:NSDeviceRGBColorSpace
                                                                    bytesPerRow:width * 4
                                                                   bitsPerPixel:32];
  memcpy(bitmap.bitmapData, pixels.bytes, pixels.length);
  bitmap.size = NSMakeSize(pointWidth, pointHeight);
  NSImage* image = [[NSImage alloc] initWithSize:bitmap.size];
  [image addRepresentation:bitmap];
  return [[NSCursor alloc] initWithImage:image hotSpot:NSMakePoint(hotSpotX, hotSpotY)];
}

static void ShowCursor(GVHelper* helper, NSCursor* cursor) {
  gCursor = cursor;
  for (GVHostSession* session in helper.sessions.allValues) {
    GVRemoteView* remote = session.remote;
    NSPoint pointer = [remote convertPoint:remote.window.mouseLocationOutsideOfEventStream
                                  fromView:nil];
    if (!remote.hiddenOrHasHiddenAncestor && NSPointInRect(pointer, remote.bounds)) {
      [gCursor set];
      break;
    }
  }
}

static void ShowPrompt(GVHostSession* session, NSDictionary* prompt, NSString* promptId) {
  GVHelper* helper = session.helper;
  GVChannel* channel = helper.channel;
  // GVDismissPrompt takes Gecko's id, which HandleFromHelper checked is a string.
  NSString* dialogId = prompt[@"id"];
  if (!session.openPrompts) {
    session.openPrompts = [NSMutableSet set];
  }
  [session.openPrompts addObject:dialogId];
  __weak GVHostSession* weakSession = session;
  GVShowPrompt(prompt, session.hostWindow, ^(id result) {
    [weakSession.openPrompts removeObject:dialogId];
    if (channel != helper.channel) {
      return;  // the helper that asked is gone
    }
    NSMutableDictionary* reply = [@{@"op" : @"promptReply", @"promptId" : promptId} mutableCopy];
    if (result) {
      reply[@"result"] = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
    }
    [helper send:reply];
  });
}

/// Passes a page's request to an app host to gOnHostRequest. A session closed
/// since gets a failed request. NO: the message is malformed.
static BOOL HandleHostRequest(GVHelper* helper, GVHostSession* session, NSDictionary* message) {
  NSString* requestId = StringField(message, @"requestId");
  NSDictionary* request = message[@"request"];
  // Only the app helper serves the app's hosts; the web helper never asks.
  if (!helper.app || !gOnHostRequest || !requestId || ![request isKindOfClass:NSDictionary.class] ||
      !StringField(request, @"url") || !StringField(request, @"method") ||
      !DataField(message, @"body") || ![request[@"headers"] isKindOfClass:NSArray.class]) {
    return NO;
  }
  NSData* headers = [NSJSONSerialization dataWithJSONObject:request[@"headers"]
                                                    options:0
                                                      error:nil];
  if (!headers) {
    return NO;
  }
  if (!session) {
    [helper send:@{@"op" : @"hostReply", @"requestId" : requestId}];
    return YES;
  }
  NSData* body = message[@"body"];
  gOnHostRequest((__bridge void*)session, requestId.UTF8String, [request[@"url"] UTF8String],
                 [request[@"method"] UTF8String],
                 [[NSString alloc] initWithData:headers encoding:NSUTF8StringEncoding].UTF8String,
                 body.bytes, body.length);
  return YES;
}

/// Handles one message from the helper. NO: the message is malformed.
static BOOL HandleFromHelper(GVHelper* helper, NSDictionary* message) {
  NSString* op = StringField(message, @"op");
  if ([op isEqualToString:@"cursor"]) {
    NSString* name = StringField(message, @"name");
    NSCursor* cursor = name ? StandardCursor(name) : PixelCursor(message);
    if (!cursor) {
      return NO;
    }
    ShowCursor(helper, cursor);
    return YES;
  }
  if ([op isEqualToString:@"promptDismiss"]) {
    NSString* promptId = StringField(message, @"promptId");
    if (!promptId) {
      return NO;
    }
    // A helper closes only its own sessions' dialogs.
    for (GVHostSession* session in helper.sessions.allValues) {
      if ([session.openPrompts containsObject:promptId]) {
        GVDismissPrompt(promptId);
        break;
      }
    }
    return YES;
  }
  if ([op isEqualToString:@"event"] && !message[@"session"]) {
    NSString* type = StringField(message, @"type");
    NSString* value = StringField(message, @"value");
    if (!type || !value) {
      return NO;
    }
    if (gOnEvent) {
      gOnEvent(NULL, type.UTF8String, value.UTF8String);
    }
    return YES;
  }
  NSNumber* sessionId = NumberField(message, @"session");
  if (!sessionId) {
    return NO;
  }
  GVHostSession* session = helper.sessions[sessionId];
  if ([op isEqualToString:@"hostRequest"]) {
    return HandleHostRequest(helper, session, message);
  }
  if ([op isEqualToString:@"loadRequest"]) {
    NSString* requestId = StringField(message, @"requestId");
    NSString* url = StringField(message, @"url");
    if (!requestId || !url) {
      return NO;
    }
    // A closed session's page goes nowhere.
    BOOL allow = session && (!gOnNavigation || gOnNavigation((__bridge void*)session, url.UTF8String));
    [helper send:@{@"op" : @"loadReply", @"requestId" : requestId, @"allow" : @(allow)}];
    return YES;
  }
  if (!session) {
    return YES;  // closed since the helper sent this
  }
  if ([op isEqualToString:@"event"]) {
    NSString* type = StringField(message, @"type");
    NSString* value = StringField(message, @"value");
    if (!type || !value) {
      return NO;
    }
    if ([type isEqualToString:@"location"] && IsWebURL(value)) {
      session.url = value;
    }
    [session emit:type.UTF8String value:value];
    return YES;
  }
  if ([op isEqualToString:@"message"]) {
    NSString* body = StringField(message, @"body");
    NSString* url = StringField(message, @"url");
    if (!helper.app || !gOnMessage || !body || !url) {
      return NO;
    }
    gOnMessage((__bridge void*)session, body.UTF8String, url.UTF8String);
    return YES;
  }
  if ([op isEqualToString:@"layer"]) {
    NSNumber* contextId = NumberField(message, @"contextId");
    if (!contextId) {
      return NO;
    }
    [session showLayer:contextId.unsignedIntValue];
    return YES;
  }
  if ([op isEqualToString:@"axToken"]) {
    NSData* token = DataField(message, @"token");
    if (!token) {
      return NO;
    }
    [session.remote showRemoteAccessibility:token];
    return YES;
  }
  if ([op isEqualToString:@"linkMenu"]) {
    NSString* uri = StringField(message, @"uri");
    if (!uri) {
      return NO;
    }
    __weak GVHostSession* weakSession = session;
    GVShowLinkMenu(uri, ^{
      [weakSession emit:"newtab" value:uri];
    });
    return YES;
  }
  if ([op isEqualToString:@"prompt"]) {
    NSData* json = DataField(message, @"prompt");
    NSString* promptId = StringField(message, @"promptId");
    NSDictionary* prompt =
        json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:nil] : nil;
    if (!promptId || ![prompt isKindOfClass:NSDictionary.class] ||
        ![prompt[@"id"] isKindOfClass:NSString.class] ||
        ![prompt[@"type"] isKindOfClass:NSString.class]) {
      return NO;
    }
    ShowPrompt(session, prompt, promptId);
    return YES;
  }
  return NO;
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
      enumerateKeysAndObjectsUsingBlock:^(NSString* name, NSString* value, BOOL* __unused stop) {
        if ([allowed containsObject:name] || [name hasPrefix:@"LC_"]) {
          [environment addObject:[NSString stringWithFormat:@"%@=%@", name, value]];
        }
      }];
  return environment;
}

@implementation GVHelper {
  BOOL _accessibilityRequested;  // of the running process
}

- (void)wantAccessibility {
  if (self.channel && !_accessibilityRequested) {
    _accessibilityRequested = YES;
    [self send:@{@"op" : @"accessibility"}];
  }
}

- (instancetype)initApp:(BOOL)app arguments:(NSArray<NSString*>*)arguments {
  if ((self = [super init])) {
    _app = app;
    _arguments = [arguments copy];
    _sessions = [NSMutableDictionary dictionary];
  }
  return self;
}

- (void)send:(NSDictionary*)message {
  [self.channel send:message];
}

/// The helper sent something it never would if it worked as written: stop
/// trusting it. Closing the connection kills it (see startIfNeeded); its
/// sessions see a crash, and reloading starts a fresh one.
- (void)kill {
  NSLog(@"[host] the Gecko %@ helper sent a malformed message; stopping it",
        self.app ? @"app" : @"web");
  [self.channel close];
}

- (void)died {
  self.channel = nil;
  _accessibilityRequested = NO;
  gCursor = nil;
  NSArray<GVHostSession*>* sessions = self.sessions.allValues;
  [self.sessions removeAllObjects];
  for (GVHostSession* session in sessions) {
    [session helperDied];
  }
}

- (void)startIfNeeded {
  if (self.channel) {
    return;
  }
  int fds[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) != 0) {
    NSLog(@"[host] socketpair failed: %s", strerror(errno));
    abort();
  }
  NSString* dir = NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent;
  NSString* executable = [dir stringByAppendingPathComponent:@"gecko-helper"];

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
  // The helper is responsible for itself, so macOS asks the user about its
  // own camera, microphone and location use, and a page can never ride on
  // what the user allowed Thunderbolt.
  responsibility_spawnattrs_setdisclaim(&attributes, 1);

  char* argv[self.arguments.count + 2];
  argv[0] = (char*)executable.fileSystemRepresentation;
  for (NSUInteger i = 0; i < self.arguments.count; i++) {
    argv[i + 1] = (char*)self.arguments[i].UTF8String;
  }
  argv[self.arguments.count + 1] = NULL;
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
    NSLog(@"[host] couldn't start %@: %s", executable, strerror(error));
    abort();
  }

  __weak GVHelper* weakSelf = self;
  __block GVChannel* channel;
  channel = [[GVChannel alloc] initWithFD:fds[0]
      onMessage:^(NSDictionary* message) {
        GVHelper* helper = weakSelf;
        if (helper && channel == helper.channel && !HandleFromHelper(helper, message)) {
          [helper kill];
        }
      }
      onClose:^{
        // A helper that closed the connection, or was cut off for a bad
        // message, doesn't get to linger. It's never reaped before this, so
        // the pid is still its own.
        kill(pid, SIGKILL);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
          waitpid(pid, NULL, 0);
        });
        GVHelper* helper = weakSelf;
        if (helper && channel == helper.channel) {
          [helper died];
        }
        channel = nil;
      }];
  self.channel = channel;
}
@end

// MARK: - API

void gv_init(gv_event_fn on_event, const char* profile_name) {
  gOnEvent = on_event;
  gWebHelper = [[GVHelper alloc] initApp:NO arguments:@[ @(profile_name) ]];
}

/// A new session in `helper`, shown over `webview` in `window` and opened.
static GVHostSession* OpenSession(GVHelper* helper, NSWindow* window, NSView* webview,
                                  const char* url, NSDictionary* appScripts,
                                  GVHostSession* opener) {
  GVHostSession* session = [GVHostSession new];
  session.sessionId = ++gLastSessionId;
  session.helper = helper;
  session.hostWindow = window;
  session.webview = webview;
  session.url = IsWebURL(@(url)) ? @(url) : @"about:blank";
  session.appScripts = appScripts;

  NSView* content = window.contentView;
  session.container = [[GVContainerView alloc] initWithFrame:content.bounds];
  session.container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  session.remote = [[GVRemoteView alloc] initWithFrame:session.container.bounds];
  session.remote.session = session;
  [session.container addSubview:session.remote];
  [content addSubview:session.container positioned:NSWindowAbove relativeTo:nil];
  session.remote.frame = [session viewFrame];

  [session openInHelper:opener];
  return session;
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

void* gv_open(void* ns_window, const char* url, void* opener) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  GVHostSession* session = OpenSession(gWebHelper, window, FindWebView(window.contentView), url,
                                       nil, (__bridge GVHostSession*)opener);
  return (__bridge_retained void*)session;
}

void gv_init_app(gv_event_fn on_event, gv_host_request_fn on_host_request,
                 gv_message_fn on_message, gv_navigation_fn on_navigation,
                 const char* profile_path, const char* hosts) {
  gOnEvent = on_event;
  gOnHostRequest = on_host_request;
  gOnMessage = on_message;
  gOnNavigation = on_navigation;
  gAppHelper = [[GVHelper alloc] initApp:YES arguments:@[ @"--app", @(profile_path), @(hosts) ]];
}

/// {scripts, origins} from gv_open_app's JSON, or nil if it isn't that.
static NSDictionary* AppScriptsFrom(const char* json) {
  NSData* data = [@(json) dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary* value = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![value isKindOfClass:NSDictionary.class] ||
      ![value[@"scripts"] isKindOfClass:NSArray.class] ||
      ![value[@"origins"] isKindOfClass:NSArray.class]) {
    return nil;
  }
  return value;
}

void* gv_open_app(void* ns_window, const char* url, const char* scripts_json) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  GVHostSession* session = OpenSession(gAppHelper, window, window.contentView, url,
                                       AppScriptsFrom(scripts_json), nil);
  return (__bridge_retained void*)session;
}

void gv_set_scripts(void* handle, const char* scripts_json) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  NSDictionary* scripts = AppScriptsFrom(scripts_json);
  if (!scripts) {
    return;
  }
  session.appScripts = scripts;
  if (session.live) {
    [session.helper send:@{
      @"op" : @"scripts",
      @"session" : @(session.sessionId),
      @"scripts" : scripts[@"scripts"],
      @"origins" : scripts[@"origins"],
    }];
  }
}

void gv_eval(void* handle, const char* script) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  if (session.live) {
    [session.helper send:@{@"op" : @"eval", @"session" : @(session.sessionId), @"script" : @(script)}];
  }
}

void gv_host_reply(const char* request_id, int status, const char* headers_json,
                   const uint8_t* body, size_t body_length) {
  NSMutableDictionary* message =
      [@{@"op" : @"hostReply", @"requestId" : @(request_id)} mutableCopy];
  NSData* data = [@(headers_json) dataUsingEncoding:NSUTF8StringEncoding];
  NSArray* headers = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (status > 0 && [headers isKindOfClass:NSArray.class]) {
    message[@"status"] = @(status);
    message[@"headers"] = headers;
    // Top level, where the channel can send it in parts.
    message[@"body"] = [NSData dataWithBytes:body length:body_length];
  }
  [gAppHelper send:message];
}

void gv_set_frame(void* handle, double x, double y, double width, double height) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  session.frame = NSMakeRect(x, y, width, height);
  session.hasFrame = YES;
  [session applyFrame];
}

void gv_load(void* handle, const char* url) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  if (!IsWebURL(@(url))) {
    return;
  }
  session.url = @(url);
  if (!session.live) {
    [session openInHelper:nil];
    return;
  }
  [session.helper send:@{@"op" : @"load", @"session" : @(session.sessionId), @"url" : session.url}];
}

void gv_set_hidden(void* handle, int hidden) {
  GVHostSession* session = (__bridge GVHostSession*)handle;
  session.hidden = hidden != 0;
  session.container.hidden = session.hidden;
  if (session.live) {
    [session.helper send:@{@"op" : @"active", @"session" : @(session.sessionId), @"active" : @(!session.hidden)}];
  }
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
    [session openInHelper:nil];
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
  [session dismissPrompts];
  session.live = NO;
  [session.helper.sessions removeObjectForKey:@(session.sessionId)];
  [session.container removeFromSuperview];
}

// The helper quits when asked, and on its own when the host's end of the
// socket closes, so the host never waits for it.
int gv_start_window_drag(void* ns_window) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  NSEvent* down = gLastMouseDown;
  GVRemoteView* view = gLastMouseDownView;
  if (!down || down.window != window || !view || !([NSEvent pressedMouseButtons] & 1)) {
    return 0;
  }
  gLastMouseDown = nil;
  // The window drag swallows the real mouse-up, so Gecko gets one now and
  // doesn't think the button stays down.
  [view sendMouse:down kind:@"up"];
  [window performWindowDragWithEvent:down];
  return 1;
}

void gv_quit(void) {
  [gWebHelper send:@{@"op" : @"quit"}];
  [gAppHelper send:@{@"op" : @"quit"}];
}
