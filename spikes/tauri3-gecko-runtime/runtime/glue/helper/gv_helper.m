/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The Gecko helper: Gecko's parent process, run apart from the host so that
// a page exploiting Gecko's networking, TLS, cookies or privileged JS lands
// here rather than in the process that holds the host's tokens and keys.
// The host (geckoview_glue.m) starts it with its end of a socket at
// kGVChannelFD and shows what it draws.
//
// Each session's Gecko view lives in a carrier window that is never on
// screen but sits exactly where the host shows the session, so screen
// coordinates (the pointer, popups, menus) mean the same in both processes.
// Gecko's composited layer tree is lifted out of the window into a CAContext,
// which the host displays with a CALayerHost (the private Core Animation API
// WebKit and Chromium use for the same thing). The host sends input back.
//
// Host → helper ops: open {session, url, opener?, screenFrame, active,
// appearance}, appearance {appearance},
// frame {session, screenFrame}, load {session, url}, back, forward, reload,
// stop, active {session, active}, close {session}, focus {session, focused}, mouse {session, kind,
// button, x, y, clicks, modifiers, pressure}, scroll {session, event},
// key {session, event}, promptReply {promptId, result?}, accessibility, quit. App mode
// adds: appScripts {scripts, origins} on open, scripts {session, scripts,
// origins}, eval {session, script}, hostReply {requestId, status?, headers?,
// body?} (no status: the request failed). Both: loadReply {requestId, allow}.
// Helper → host ops: event {session?, type, value}, layer {session,
// contextId}, axToken {session, token}, prompt {session, promptId, prompt}, promptDismiss {promptId},
// loadRequest {session, requestId, url}, hostRequest {session, requestId,
// request {url, method, headers}, body} and message {session, body, url}
// (app mode),
// linkMenu {session, uri}, cursor {name} or {pixels, width, height,
// pointWidth, pointHeight, hotSpotX, hotSpotY} (RGBA, 8 bits a sample).
// Event payloads are CGEvent data (CGEventCreateData).

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>

#import "gv_channel.h"
#import "gv_engine.h"
#import "gv_remote_accessibility.h"

// MARK: - Private Core Animation API

typedef uint32_t CGSConnectionID;
extern CGSConnectionID CGSMainConnectionID(void);
extern NSString* const kCAContextCIFilterBehavior;

@interface CAContext : NSObject
+ (instancetype)contextWithCGSConnection:(CGSConnectionID)connection
                                 options:(NSDictionary*)options;
@property(readonly) uint32_t contextId;
@property(strong) CALayer* layer;
@end

@interface NSView (GeckoChildView)
- (CALayer*)rootCALayer;  // ChildView's: where Gecko composites
@end

static GVChannel* gChannel;

// MARK: - Carrier window

// Never on screen, but Gecko must take it for the key window when the host
// gives the session focus, and for one on the active Space, or it ignores
// keys and the pointer (ChildViewMouseTracker::MouseEnteredWindow).
@interface GVCarrierWindow : NSWindow
@property(nonatomic) BOOL focused;
@end

@implementation GVCarrierWindow
- (BOOL)isKeyWindow {
  return self.focused;
}

- (BOOL)isMainWindow {
  return self.focused;
}

- (BOOL)canBecomeKeyWindow {
  return NO;
}

- (BOOL)isOnActiveSpace {
  return YES;
}
@end

// MARK: - Sessions

@interface GVHelperSession : NSObject
@property(nonatomic) NSInteger hostId;
@property(nonatomic, strong) GVCarrierWindow* carrier;
@property(nonatomic, strong) GVEngineSession* engine;
@property(nonatomic, strong) CAContext* context;
@end

@implementation GVHelperSession
@end

static NSMutableDictionary<NSNumber*, GVHelperSession*>* gSessions;
static NSMutableDictionary<NSString*, GVPromptReply>* gPromptReplies;
static NSMutableDictionary<NSString*, GVHostReply>* gHostReplies;  // app mode
static NSMutableDictionary<NSString*, GVLoadReply>* gLoadReplies;

static GVHelperSession* SessionFor(GVEngineSession* engine) {
  return engine ? gSessions[@(engine.hostId)] : nil;
}

static NSRect RectFrom(NSArray<NSNumber*>* values) {
  return NSMakeRect(values[0].doubleValue, values[1].doubleValue, values[2].doubleValue,
                    values[3].doubleValue);
}

static void PlaceCarrier(GVHelperSession* session, NSRect screenFrame) {
  [session.carrier setFrame:screenFrame display:NO];
  [session.engine setFrame:session.carrier.contentView.bounds];
}

// Gecko takes light or dark from NSApp (nsLookAndFeel observes its
// effectiveAppearance), so the helper's app adopts its host window's. One
// helper serves every window of the app, which share the app's theme.
static void ApplyAppearance(NSDictionary* message) {
  NSString* name = message[@"appearance"];
  if ([name isKindOfClass:NSString.class] &&
      ([name isEqualToString:NSAppearanceNameAqua] ||
       [name isEqualToString:NSAppearanceNameDarkAqua])) {
    NSApp.appearance = [NSAppearance appearanceNamed:name];
  }
}

static void Open(NSDictionary* message) {
  ApplyAppearance(message);
  GVHelperSession* session = [GVHelperSession new];
  session.hostId = [message[@"session"] integerValue];
  NSRect screenFrame = RectFrom(message[@"screenFrame"]);
  session.carrier = [[GVCarrierWindow alloc] initWithContentRect:screenFrame
                                                       styleMask:NSWindowStyleMaskBorderless
                                                         backing:NSBackingStoreBuffered
                                                           defer:NO];
  session.carrier.releasedWhenClosed = NO;
  // Gecko's view asks its window whether it's opaque. A clear carrier lets a
  // transparent page show the host's backdrop through the CALayerHost.
  session.carrier.opaque = NO;
  session.carrier.backgroundColor = NSColor.clearColor;
  gSessions[@(session.hostId)] = session;

  GVHelperSession* opener = message[@"opener"] ? gSessions[message[@"opener"]] : nil;
  session.engine = [GVEngineSession openIn:session.carrier.contentView
                                    hostId:session.hostId
                                       url:message[@"url"]
                                    opener:opener.engine
                                appScripts:message[@"appScripts"]];
  [session.engine setActive:[message[@"active"] boolValue]];
  PlaceCarrier(session, screenFrame);
}

static void Close(GVHelperSession* session) {
  [gSessions removeObjectForKey:@(session.hostId)];
  [session.engine close];
  session.context.layer = nil;
  [session.carrier close];
}

static void SetFocused(GVHelperSession* session, BOOL focused) {
  GVCarrierWindow* carrier = session.carrier;
  if (carrier.focused == focused) {
    return;
  }
  NSView* view = session.engine.geckoView;
  if (focused && view && carrier.firstResponder != view) {
    [carrier makeFirstResponder:view];
  }
  carrier.focused = focused;
  // How a window without Gecko's WindowDelegate tells Gecko about key
  // changes (TopLevelWindowData in nsWindowMap.mm).
  [NSNotificationCenter.defaultCenter
      postNotificationName:focused ? NSWindowDidBecomeKeyNotification
                                   : NSWindowDidResignKeyNotification
                    object:carrier];
}

// MARK: - Input

static NSEventType MouseEventType(NSString* kind, NSInteger button) {
  if ([kind isEqualToString:@"moved"]) {
    return NSEventTypeMouseMoved;
  }
  NSArray<NSNumber*>* types;
  switch (button) {
    case 0:
      types = @[ @(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp),
                 @(NSEventTypeLeftMouseDragged) ];
      break;
    case 1:
      types = @[ @(NSEventTypeRightMouseDown), @(NSEventTypeRightMouseUp),
                 @(NSEventTypeRightMouseDragged) ];
      break;
    default:
      types = @[ @(NSEventTypeOtherMouseDown), @(NSEventTypeOtherMouseUp),
                 @(NSEventTypeOtherMouseDragged) ];
  }
  NSUInteger index = [@[ @"down", @"up", @"dragged" ] indexOfObject:kind];
  return (NSEventType)types[index == NSNotFound ? 0 : index].unsignedIntegerValue;
}

// Sends the event straight to Gecko's view: through the window, AppKit would
// try to make the carrier key, or order it in, on a click.
static void Mouse(GVHelperSession* session, NSDictionary* message) {
  NSView* view = session.engine.geckoView;
  if (!view) {
    return;
  }
  NSString* kind = message[@"kind"];
  NSPoint inView = NSMakePoint([message[@"x"] doubleValue], [message[@"y"] doubleValue]);
  NSPoint inWindow = [view convertPoint:inView toView:nil];
  NSInteger windowNumber = session.carrier.windowNumber;
  NSEventModifierFlags modifiers = [message[@"modifiers"] unsignedIntegerValue];
  NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;

  if ([kind isEqualToString:@"exited"] || [kind isEqualToString:@"entered"]) {
    NSEvent* event = [NSEvent enterExitEventWithType:[kind isEqualToString:@"entered"]
                                                         ? NSEventTypeMouseEntered
                                                         : NSEventTypeMouseExited
                                            location:inWindow
                                       modifierFlags:modifiers
                                           timestamp:now
                                        windowNumber:windowNumber
                                             context:nil
                                         eventNumber:0
                                      trackingNumber:0
                                            userData:NULL];
    if (event.type == NSEventTypeMouseEntered) {
      [view mouseEntered:event];
    } else {
      [view mouseExited:event];
    }
    return;
  }

  NSInteger button = [message[@"button"] integerValue];
  NSEvent* event = [NSEvent mouseEventWithType:MouseEventType(kind, button)
                                      location:inWindow
                                 modifierFlags:modifiers
                                     timestamp:now
                                  windowNumber:windowNumber
                                       context:nil
                                   eventNumber:0
                                    clickCount:[message[@"clicks"] integerValue]
                                      pressure:[message[@"pressure"] floatValue]];
  switch (event.type) {
    case NSEventTypeLeftMouseDown:
      SetFocused(session, YES);
      [view mouseDown:event];
      break;
    case NSEventTypeLeftMouseUp:
      [view mouseUp:event];
      break;
    case NSEventTypeLeftMouseDragged:
      [view mouseDragged:event];
      break;
    case NSEventTypeRightMouseDown:
      [view rightMouseDown:event];
      break;
    case NSEventTypeRightMouseUp:
      [view rightMouseUp:event];
      break;
    case NSEventTypeRightMouseDragged:
      [view rightMouseDragged:event];
      break;
    case NSEventTypeOtherMouseDown:
      [view otherMouseDown:event];
      break;
    case NSEventTypeOtherMouseUp:
      [view otherMouseUp:event];
      break;
    case NSEventTypeOtherMouseDragged:
      [view otherMouseDragged:event];
      break;
    default:
      [view mouseMoved:event];
  }
}

// The host's own event, phases and momentum included, without a window.
static NSEvent* EventFromHost(NSData* data) {
  CGEventRef cgEvent = CGEventCreateFromData(NULL, (__bridge CFDataRef)data);
  if (!cgEvent) {
    return nil;
  }
  NSEvent* event = [NSEvent eventWithCGEvent:cgEvent];
  CFRelease(cgEvent);
  return event;
}

// A scroll event from the host, in the carrier. AppKit has no constructor for
// scroll events, and one made from a CGEvent has no window, its location on
// the screen; Gecko places scrolls by the event's window, so this stands in
// for the event with the carrier as its window.
@interface GVCarrierEvent : NSProxy
- (instancetype)initWithEvent:(NSEvent*)event window:(NSWindow*)window;
@end

@implementation GVCarrierEvent {
  NSEvent* _event;
  NSWindow* _window;
}

- (instancetype)initWithEvent:(NSEvent*)event window:(NSWindow*)window {
  _event = event;
  _window = window;
  return self;
}

- (NSWindow*)window {
  return _window;
}

- (NSInteger)windowNumber {
  return _window.windowNumber;
}

- (NSPoint)locationInWindow {
  return [_window convertPointFromScreen:_event.locationInWindow];
}

- (id)forwardingTargetForSelector:(SEL __unused)selector {
  return _event;
}

- (NSMethodSignature*)methodSignatureForSelector:(SEL)selector {
  return [_event methodSignatureForSelector:selector];
}

- (void)forwardInvocation:(NSInvocation*)invocation {
  [invocation invokeWithTarget:_event];
}
@end

static void Scroll(GVHelperSession* session, NSDictionary* message) {
  NSEvent* event = EventFromHost(message[@"event"]);
  NSView* view = session.engine.geckoView;
  if (event && view) {
    [view scrollWheel:(NSEvent*)[[GVCarrierEvent alloc] initWithEvent:event
                                                               window:session.carrier]];
  }
}

static void Key(GVHelperSession* session, NSDictionary* message) {
  NSEvent* event = EventFromHost(message[@"event"]);
  if (!event || !session.engine.geckoView) {
    return;
  }
  // The host's event belongs to the host's window; Gecko wants it from the
  // carrier, which is where it looks for its focused view.
  NSEvent* forCarrier = event;
  if (event.type == NSEventTypeKeyDown || event.type == NSEventTypeKeyUp) {
    forCarrier = [NSEvent keyEventWithType:event.type
                                  location:NSZeroPoint
                             modifierFlags:event.modifierFlags
                                 timestamp:event.timestamp
                              windowNumber:session.carrier.windowNumber
                                   context:nil
                                characters:event.characters
               charactersIgnoringModifiers:event.charactersIgnoringModifiers
                                 isARepeat:event.isARepeat
                                   keyCode:event.keyCode];
  }
  SetFocused(session, YES);
  GVCarrierWindow* carrier = session.carrier;
  if (forCarrier.type == NSEventTypeKeyDown &&
      (forCarrier.modifierFlags & NSEventModifierFlagCommand) &&
      [carrier performKeyEquivalent:forCarrier]) {
    return;
  }
  [carrier sendEvent:forCarrier];
}

// MARK: - Cursor

// Gecko sets its cursors itself (MOZDynamicCursor), but only the active
// application's cursor shows, and that is the host: so report them.
static void (*gOriginalCursorSet)(id, SEL);

static NSDictionary<NSString*, NSCursor*>* StandardCursors(void) {
  return @{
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
}

// A page's own cursor as raw pixels, at twice its size in points: the host
// builds the image from them rather than decoding image data from here.
static NSDictionary* CursorPixels(NSCursor* cursor) {
  NSSize size = cursor.image.size;
  NSInteger width = (NSInteger)ceil(size.width * 2);
  NSInteger height = (NSInteger)ceil(size.height * 2);
  if (width < 1 || height < 1 || width > kGVMaxCursorPixels || height > kGVMaxCursorPixels) {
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
  bitmap.size = size;
  [NSGraphicsContext saveGraphicsState];
  NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
  [cursor.image drawInRect:NSMakeRect(0, 0, size.width, size.height)];
  [NSGraphicsContext restoreGraphicsState];
  return @{
    @"pixels" : [NSData dataWithBytes:bitmap.bitmapData length:(NSUInteger)(width * height * 4)],
    @"width" : @(width),
    @"height" : @(height),
    @"pointWidth" : @(size.width),
    @"pointHeight" : @(size.height),
    @"hotSpotX" : @(cursor.hotSpot.x),
    @"hotSpotY" : @(cursor.hotSpot.y),
  };
}

static void CursorSet(NSCursor* cursor, SEL cmd) {
  gOriginalCursorSet(cursor, cmd);
  if ([cursor isKindOfClass:NSClassFromString(@"MOZDynamicCursor")]) {
    return;  // it sets the cursor it stands for, which is reported then
  }
  __block NSString* name = nil;
  [StandardCursors() enumerateKeysAndObjectsUsingBlock:^(NSString* key, NSCursor* standard,
                                                         BOOL* stop) {
    if (standard == cursor) {
      name = key;
      *stop = YES;
    }
  }];
  if (name) {
    [gChannel send:@{@"op" : @"cursor", @"name" : name}];
    return;
  }
  NSDictionary* pixels = CursorPixels(cursor);
  if (pixels) {
    NSMutableDictionary* message = [pixels mutableCopy];
    message[@"op"] = @"cursor";
    [gChannel send:message];
  }
}

static void ReportCursors(void) {
  Method method = class_getInstanceMethod(NSCursor.class, @selector(set));
  gOriginalCursorSet = (void (*)(id, SEL))method_setImplementation(method, (IMP)CursorSet);
}

// MARK: - Engine delegate

@interface GVHelper : NSObject <NSApplicationDelegate, GVEngineDelegate>
@end

@implementation GVHelper

- (void)session:(GVEngineSession*)engine event:(NSString*)type value:(NSString*)value {
  NSMutableDictionary* message = [@{@"op" : @"event", @"type" : type, @"value" : value} mutableCopy];
  if (engine) {
    message[@"session"] = @(engine.hostId);
  }
  [gChannel send:message];
}

- (void)session:(GVEngineSession*)engine
         prompt:(NSDictionary*)prompt
          reply:(GVPromptReply)reply {
  NSString* promptId = prompt[@"id"];
  NSData* json = [NSJSONSerialization dataWithJSONObject:prompt options:0 error:nil];
  if (!promptId || !json) {
    reply(nil);
    return;
  }
  gPromptReplies[promptId] = reply;
  // JSON: GeckoView's prompt holds nulls, which a property list can't.
  [gChannel send:@{
    @"op" : @"prompt",
    @"session" : @(engine.hostId),
    @"promptId" : promptId,
    @"prompt" : json,
  }];
}

- (void)dismissPrompt:(NSString*)promptId {
  GVPromptReply reply = gPromptReplies[promptId];
  if (!reply) {
    return;
  }
  [gPromptReplies removeObjectForKey:promptId];
  reply(nil);
  [gChannel send:@{@"op" : @"promptDismiss", @"promptId" : promptId}];
}

- (void)session:(GVEngineSession*)engine
    hostRequest:(NSDictionary*)request
          reply:(GVHostReply)reply {
  NSString* requestId = [NSUUID UUID].UUIDString;
  gHostReplies[requestId] = reply;
  // The body travels at the top level, where the channel splits a large one.
  NSMutableDictionary* fields = [request mutableCopy];
  NSData* body = fields[@"body"];
  [fields removeObjectForKey:@"body"];
  [gChannel send:@{
    @"op" : @"hostRequest",
    @"session" : @(engine.hostId),
    @"requestId" : requestId,
    @"request" : fields,
    @"body" : [body isKindOfClass:NSData.class] ? body : [NSData data],
  }];
}

- (void)session:(GVEngineSession*)engine loadRequest:(NSString*)uri reply:(GVLoadReply)reply {
  NSString* requestId = [NSUUID UUID].UUIDString;
  gLoadReplies[requestId] = reply;
  [gChannel send:@{
    @"op" : @"loadRequest",
    @"session" : @(engine.hostId),
    @"requestId" : requestId,
    @"url" : uri,
  }];
}

- (void)session:(GVEngineSession*)engine message:(NSString*)body url:(NSString*)url {
  [gChannel send:@{
    @"op" : @"message",
    @"session" : @(engine.hostId),
    @"body" : body ?: @"",
    @"url" : url ?: @"",
  }];
}

- (void)session:(GVEngineSession*)engine linkMenu:(NSString*)uri {
  [gChannel send:@{@"op" : @"linkMenu", @"session" : @(engine.hostId), @"uri" : uri}];
}

// Lifts Gecko's composited layer tree out of the carrier into a context of
// its own, which the host can show.
- (void)sessionDidEmbed:(GVEngineSession*)engine {
  GVHelperSession* session = SessionFor(engine);
  CALayer* root = engine.geckoView.rootCALayer;
  if (!session || !root) {
    return;
  }
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  [root removeFromSuperlayer];
  // Gecko composites top-down, as in its flipped pixel-hosting view.
  root.geometryFlipped = YES;
  session.context = [CAContext contextWithCGSConnection:CGSMainConnectionID()
                                                options:@{kCAContextCIFilterBehavior : @"ignore"}];
  session.context.layer = root;
  [CATransaction commit];
  [gChannel send:@{
    @"op" : @"layer",
    @"session" : @(session.hostId),
    @"contextId" : @(session.context.contextId),
  }];
  // The host puts Gecko's accessibility tree under the session's view, as
  // WebKit does for its web process.
  NSData* token = [NSAccessibilityRemoteUIElement remoteTokenForLocalUIElement:engine.geckoView];
  if (token) {
    [gChannel send:@{@"op" : @"axToken", @"session" : @(session.hostId), @"token" : token}];
  }
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication*)__unused sender {
  // Gecko runs its quit, then stops NSApp itself.
  return GVEngineQuitIfRunning() ? NSTerminateCancel : NSTerminateNow;
}
@end

// MARK: - Main

static void HandleFromHost(NSDictionary* message) {
  NSString* op = message[@"op"];
  if ([op isEqualToString:@"open"]) {
    Open(message);
    return;
  }
  if ([op isEqualToString:@"promptReply"]) {
    GVPromptReply reply = gPromptReplies[message[@"promptId"]];
    [gPromptReplies removeObjectForKey:message[@"promptId"]];
    if (reply) {
      NSData* json = message[@"result"];
      reply(json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:nil] : nil);
    }
    return;
  }
  if ([op isEqualToString:@"hostReply"]) {
    GVHostReply reply = gHostReplies[message[@"requestId"]];
    [gHostReplies removeObjectForKey:message[@"requestId"]];
    if (reply) {
      reply(message[@"status"]
                ? @{
                    @"status" : message[@"status"],
                    @"headers" : message[@"headers"],
                    @"body" : message[@"body"],
                  }
                : nil);
    }
    return;
  }
  if ([op isEqualToString:@"accessibility"]) {
    GVEngineEnableAccessibility();
    return;
  }
  if ([op isEqualToString:@"appearance"]) {
    ApplyAppearance(message);
    return;
  }
  if ([op isEqualToString:@"loadReply"]) {
    GVLoadReply reply = gLoadReplies[message[@"requestId"]];
    [gLoadReplies removeObjectForKey:message[@"requestId"]];
    if (reply) {
      reply([message[@"allow"] boolValue]);
    }
    return;
  }
  if ([op isEqualToString:@"quit"]) {
    [NSApp terminate:nil];
    return;
  }
  GVHelperSession* session = gSessions[message[@"session"]];
  if (!session) {
    return;
  }
  if ([op isEqualToString:@"eval"]) {
    [session.engine eval:message[@"script"]];
  } else if ([op isEqualToString:@"scripts"]) {
    [session.engine setScripts:message[@"scripts"] origins:message[@"origins"]];
  } else if ([op isEqualToString:@"frame"]) {
    PlaceCarrier(session, RectFrom(message[@"screenFrame"]));
  } else if ([op isEqualToString:@"load"]) {
    [session.engine load:message[@"url"]];
  } else if ([op isEqualToString:@"back"]) {
    [session.engine goBack];
  } else if ([op isEqualToString:@"forward"]) {
    [session.engine goForward];
  } else if ([op isEqualToString:@"reload"]) {
    [session.engine reload];
  } else if ([op isEqualToString:@"stop"]) {
    [session.engine stop];
  } else if ([op isEqualToString:@"active"]) {
    [session.engine setActive:[message[@"active"] boolValue]];
  } else if ([op isEqualToString:@"close"]) {
    Close(session);
  } else if ([op isEqualToString:@"focus"]) {
    SetFocused(session, [message[@"focused"] boolValue]);
  } else if ([op isEqualToString:@"mouse"]) {
    Mouse(session, message);
  } else if ([op isEqualToString:@"scroll"]) {
    Scroll(session, message);
  } else if ([op isEqualToString:@"key"]) {
    Key(session, message);
  } else if ([op isEqualToString:@"edit"]) {
    // The host's Edit menu: Gecko's view implements cut:, copy:, paste:,
    // delete: and selectAll: as content commands.
    SEL action = NSSelectorFromString(message[@"action"]);
    NSView* view = session.engine.geckoView;
    if ([@[ @"cut:", @"copy:", @"paste:", @"delete:", @"selectAll:" ]
            containsObject:message[@"action"]] &&
        [view respondsToSelector:action]) {
      SetFocused(session, YES);
      [NSApp sendAction:action to:view from:nil];
    }
  }
}

// gecko-helper [profile name]: web mode, throwaway private sessions.
// gecko-helper --app <profile path> <host,host...>: app mode, for the host's
// own app (see gv_engine.h).
int main(int argc, char** argv) {
  @autoreleasepool {
    BOOL appMode = argc > 3 && strcmp(argv[1], "--app") == 0;
    NSString* profile = argc > 1 ? @(argv[1]) : @"geckoview-helper-profile";
    // The carrier windows are never on screen, so Gecko would take every
    // session for occluded and stop painting it.
    setenv("MOZ_WINDOW_OCCLUSION", "0", 1);
    // The host shows this process's accessibility tree (axToken).
    [NSAccessibilityRemoteUIElement registerRemoteUIProcessIdentifier:getppid()];

    NSApplication* app = NSApplication.sharedApplication;
    // No Dock icon or menu bar: the host is the app the user sees.
    app.activationPolicy = NSApplicationActivationPolicyAccessory;
    GVHelper* helper = [GVHelper new];
    app.delegate = helper;
    gSessions = [NSMutableDictionary dictionary];
    gPromptReplies = [NSMutableDictionary dictionary];
    ReportCursors();
    gHostReplies = [NSMutableDictionary dictionary];
    gLoadReplies = [NSMutableDictionary dictionary];
    if (appMode) {
      GVEngineInitApp(helper, @(argv[2]), [@(argv[3]) componentsSeparatedByString:@","]);
    } else {
      GVEngineInit(helper, profile);
    }

    gChannel = [[GVChannel alloc] initWithFD:kGVChannelFD
        onMessage:^(NSDictionary* message) {
          HandleFromHost(message);
        }
        onClose:^{
          // The host is gone: quit, and don't outlive it if Gecko hangs.
          dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC),
                         dispatch_get_main_queue(), ^{
                           _exit(0);
                         });
          if (!GVEngineQuitIfRunning()) {
            _exit(0);
          }
        }];
    [app run];
  }
  return 0;
}
