/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// GeckoView for macOS behind a C API (geckoview_glue.h). The event bus is the
// same Objective-C port of the iOS Swift EventDispatcher as host-appkit.

#import <AppKit/AppKit.h>
#import <objc/runtime.h>

#import "GeckoView/GeckoViewMacBootstrap.h"
#import "GeckoView/GeckoViewSwiftSupport.h"

#include "geckoview_glue.h"

static gv_event_fn gOnEvent;

typedef void (^GVHandler)(NSString* type, NSDictionary* message,
                          id<EventCallback> callback);

@interface GVDispatcher : NSObject <SwiftEventDispatcher>
@property(nonatomic, copy) GVHandler handler;
@property(nonatomic, copy) NSSet<NSString*>* listenedTypes;
- (void)dispatch:(NSString*)type message:(NSDictionary*)message;
@end

@implementation GVDispatcher {
  id<GeckoEventDispatcher> _gecko;
  NSMutableArray* _queue;  // nil once Gecko activates the session
}

- (instancetype)init {
  if ((self = [super init])) {
    _queue = [NSMutableArray array];
    _listenedTypes = [NSSet set];
  }
  return self;
}

- (void)dispatch:(NSString*)type message:(NSDictionary*)message {
  if (_queue) {
    [_queue addObject:@[ type, message ?: [NSNull null] ]];
    return;
  }
  [_gecko dispatchToGecko:type message:message callback:nil];
}

- (void)attach:(id<GeckoEventDispatcher>)gecko {
  _gecko = gecko;
}

- (void)dispatchToSwift:(NSString*)type
                message:(id)message
               callback:(id<EventCallback>)callback {
  if (self.handler) {
    self.handler(type, message, callback);
  } else {
    [callback sendSuccess:nil];
  }
}

- (BOOL)hasListener:(NSString*)type {
  return [self.listenedTypes containsObject:type];
}

- (void)activate {
  NSArray* queued = _queue;
  _queue = nil;
  for (NSArray* event in queued) {
    id message = event[1] == [NSNull null] ? nil : event[1];
    [_gecko dispatchToGecko:event[0] message:message callback:nil];
  }
}
@end

@interface GVRuntime : NSObject <SwiftGeckoViewRuntime>
@end

@implementation GVRuntime {
  GVDispatcher* _runtimeDispatcher;
  NSMutableDictionary<NSString*, GVDispatcher*>* _named;
}

- (instancetype)init {
  if ((self = [super init])) {
    _runtimeDispatcher = [GVDispatcher new];
    _named = [NSMutableDictionary dictionary];
  }
  return self;
}

- (id<SwiftEventDispatcher>)runtimeDispatcher {
  return _runtimeDispatcher;
}

- (id<SwiftEventDispatcher>)dispatcherByName:(const char*)name {
  NSString* key = @(name);
  if (!_named[key]) {
    _named[key] = [GVDispatcher new];
  }
  return _named[key];
}
@end

// Gecko activates a ChildView (focus, caret, key events into content) when
// the view's window becomes key with the view as first responder. It only
// watches its own windows, and the session's own window is off screen, so the
// host keeps Gecko's window from ever becoming key and reports the host
// window's state instead, including focus moving in and out of the view
// inside an already-key window (which posts no notification).
@interface GVFocusTracker : NSObject
- (instancetype)initWithWindow:(NSWindow*)window view:(NSView*)view;
@end

@implementation GVFocusTracker {
  __weak NSWindow* _window;
  __weak NSView* _view;
  BOOL _active;
}

- (instancetype)initWithWindow:(NSWindow*)window view:(NSView*)view {
  if ((self = [super init])) {
    _window = window;
    _view = view;
    NSNotificationCenter* center = NSNotificationCenter.defaultCenter;
    [center addObserver:self
               selector:@selector(update)
                   name:NSWindowDidBecomeKeyNotification
                 object:window];
    [center addObserver:self
               selector:@selector(update)
                   name:NSWindowDidResignKeyNotification
                 object:window];
    [window addObserver:self forKeyPath:@"firstResponder" options:0 context:nil];
  }
  return self;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [_window removeObserver:self forKeyPath:@"firstResponder"];
}

- (void)observeValueForKeyPath:(NSString*)keyPath
                      ofObject:(id)object
                        change:(NSDictionary*)change
                       context:(void*)context {
  [self update];
}

- (void)update {
  NSWindow* window = _window;
  BOOL active = window.isKeyWindow && window.firstResponder == _view;
  if (active == _active) {
    return;
  }
  _active = active;
  SEL sel = NSSelectorFromString(active ? @"viewsWindowDidBecomeKey"
                                        : @"viewsWindowDidResignKey");
  if ([_view respondsToSelector:sel]) {
    ((void (*)(id, SEL))[_view methodForSelector:sel])(_view, sel);
  }
}
@end

static BOOL GVNo(id __unused self, SEL __unused cmd) { return NO; }

/// Turn `window` into an instance of a subclass of its class that can never be
/// key or main (keeping Gecko's isKindOfClass: checks true).
static void MakeNeverKey(NSWindow* window) {
  Class base = object_getClass(window);
  NSString* name = [@"GVNeverKey_" stringByAppendingString:@(class_getName(base))];
  Class sub = NSClassFromString(name);
  if (!sub) {
    sub = objc_allocateClassPair(base, name.UTF8String, 0);
    class_addMethod(sub, @selector(canBecomeKeyWindow), (IMP)GVNo, "c@:");
    class_addMethod(sub, @selector(canBecomeMainWindow), (IMP)GVNo, "c@:");
    objc_registerClassPair(sub);
  }
  object_setClass(window, sub);
}

@interface GVSession : NSObject
@property(nonatomic, strong) GVDispatcher* dispatcher;
@property(nonatomic, strong) id<GeckoViewWindow> geckoWindow;
@property(nonatomic, strong) NSView* view;
@property(nonatomic, weak) NSView* webview;  // Tauri's WKWebView
@property(nonatomic, strong) GVFocusTracker* focus;
@property(nonatomic, strong) NSWindow* geckoOwnWindow;
@end

@implementation GVSession

- (void)emit:(const char*)type value:(NSString*)value {
  if (gOnEvent) {
    gOnEvent((__bridge void*)self, type, (value ?: @"").UTF8String);
  }
}

- (void)handle:(NSString*)type
       message:(NSDictionary*)message
      callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:OnLoadRequest"]) {
    [callback sendSuccess:@YES];  // allow every load
    return;
  }
  if ([type isEqualToString:@"GeckoView:LocationChange"]) {
    if ([message[@"isTopLevel"] boolValue]) {
      [self emit:"location" value:message[@"uri"]];
    }
  } else if ([type isEqualToString:@"GeckoView:PageStop"]) {
    [self emit:"pagestop" value:nil];
  } else if ([type isEqualToString:@"GeckoView:PageTitleChanged"]) {
    [self emit:"title" value:message[@"title"]];
  } else if ([type isEqualToString:@"GeckoView:SecurityChanged"]) {
    BOOL secure = [message[@"identity"][@"secure"] boolValue];
    [self emit:"security" value:secure ? @"secure" : @"insecure"];
  } else if ([type isEqualToString:@"GeckoView:ContentCrash"] ||
             [type isEqualToString:@"GeckoView:ContentKill"]) {
    [self emit:"crash" value:nil];
  }
  [callback sendSuccess:nil];
}
@end

int gv_main(int argc, char** argv, gv_run_loop_fn run_loop, void* context,
            gv_event_fn on_event) {
  @autoreleasepool {
    gOnEvent = on_event;

    // Spike: the session's own NSWindow is ordered out, so macOS reports it
    // occluded and Gecko pauses its compositor. The real fix is to take
    // visibility from the host window.
    setenv("MOZ_WINDOW_OCCLUSION", "0", 1);

    // Keep the spike's profile out of the user's real Firefox profiles.
    NSString* profile = [NSTemporaryDirectory()
        stringByAppendingPathComponent:@"geckoview-tauri-spike-profile"];
    [NSFileManager.defaultManager createDirectoryAtPath:profile
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];

    // -silent: no DefaultCLH startup window (see host-appkit/main.m).
    char* geckoArgv[] = {argc > 0 ? argv[0] : (char*)"host", (char*)"-silent",
                         (char*)"-profile",
                         (char*)profile.fileSystemRepresentation, NULL};
    return GeckoViewMacMain(4, geckoArgv, [GVRuntime new], run_loop, context);
  }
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

void* gv_open(void* ns_window, const char* url) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  NSView* parent = window.contentView;
  // Lets a test capture just this window: screencapture -l<id>.
  NSLog(@"[host] window id %ld, NSApp is %@, delegate %@",
        (long)window.windowNumber, NSApp.className,
        NSStringFromClass([(id)NSApp.delegate class]));
  GVSession* session = [GVSession new];
  session.webview = FindWebView(parent);

  session.dispatcher = [GVDispatcher new];
  session.dispatcher.listenedTypes = [NSSet setWithArray:@[
    @"GeckoView:LocationChange", @"GeckoView:OnLoadRequest",
    @"GeckoView:PageStart", @"GeckoView:PageStop",
    @"GeckoView:ProgressChanged", @"GeckoView:SecurityChanged",
    @"GeckoView:PageTitleChanged", @"GeckoView:ContentCrash",
    @"GeckoView:ContentKill"
  ]];
  __weak GVSession* weakSession = session;
  session.dispatcher.handler =
      ^(NSString* type, NSDictionary* message, id<EventCallback> callback) {
        [weakSession handle:type message:message callback:callback];
      };

  // Nullable settings must be explicit nulls; GeckoView checks `!== null`.
  NSDictionary* settings = @{
    @"chromeUri" : [NSNull null],
    @"userAgentOverride" : [NSNull null],
    @"sessionContextId" : [NSNull null],
    @"unsafeSessionContextId" : [NSNull null],
    @"screenId" : @0,
    @"useTrackingProtection" : @YES,
    @"userAgentMode" : @1,  // USER_AGENT_MODE_DESKTOP
    @"viewportMode" : @1,   // VIEWPORT_MODE_DESKTOP
    @"displayMode" : @0,    // DISPLAY_MODE_BROWSER
    @"suspendMediaWhenInactive" : @NO,
    @"allowJavascript" : @YES,
    @"fullAccessibilityTree" : @NO,
    @"isPopup" : @NO,
  };
  NSDictionary* modules = @{
    @"GeckoViewContent" : @YES,
    @"GeckoViewNavigation" : @YES,
    @"GeckoViewProgress" : @YES,
    @"GeckoViewProcessHangMonitor" : @NO,
    @"GeckoViewPermission" : @NO,
  };
  NSString* sessionId =
      [[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-"
                                                          withString:@""];

  // Private: like Thunderbolt's current in-app browser, nothing persists.
  session.geckoWindow = GeckoViewOpenWindow(
      sessionId, session.dispatcher,
      @{@"settings" : settings, @"modules" : modules}, true);

  session.view = [session.geckoWindow view];
  session.geckoOwnWindow = session.view.window;
  [session.view removeFromSuperview];
  [session.geckoOwnWindow orderOut:nil];
  MakeNeverKey(session.geckoOwnWindow);
  [parent addSubview:session.view positioned:NSWindowAbove relativeTo:nil];
  session.focus = [[GVFocusTracker alloc] initWithWindow:window
                                                    view:session.view];
  [window makeKeyAndOrderFront:nil];

  [session.dispatcher dispatch:@"GeckoView:SetActive" message:@{@"active" : @YES}];
  gv_load((__bridge void*)session, url);

  return (__bridge_retained void*)session;
}

void gv_set_frame(void* handle, double x, double y, double width,
                  double height) {
  GVSession* session = (__bridge GVSession*)handle;
  // The frame is a DOM rect. The webview runs under the title bar and WebKit
  // insets the page by the safe area, so DOM y=0 is the inset's bottom edge.
  NSView* webview = session.webview;
  CGFloat top = y + webview.safeAreaInsets.top;
  CGFloat webviewY =
      webview.isFlipped ? top : webview.bounds.size.height - top - height;
  session.view.frame =
      [webview convertRect:NSMakeRect(x, webviewY, width, height)
                    toView:session.view.superview];
  // Spike: the widget still takes its size from Gecko's own off-screen window,
  // whose content view runs under its title bar; Gecko excludes the title
  // bar, so size the window by its layout rect.
  NSWindow* own = session.geckoOwnWindow;
  CGFloat titlebar = own.frame.size.height - own.contentLayoutRect.size.height;
  [own setFrame:NSMakeRect(own.frame.origin.x, own.frame.origin.y, width,
                           height + titlebar)
        display:NO];
}

void gv_load(void* handle, const char* url) {
  GVSession* session = (__bridge GVSession*)handle;
  [session.dispatcher dispatch:@"GeckoView:LoadUri"
                       message:@{
                         @"uri" : @(url),
                         @"flags" : @0,
                         @"headerFilter" : @1,  // HEADER_FILTER_CORS_SAFELISTED
                       }];
}

// Installed on tao's app delegate in place of Gecko's MacApplicationDelegate:
// Cmd-Q and logout go through [NSApp terminate:], which Gecko has swizzled to
// do nothing but post WillTerminate, so Gecko must start its quit here. Gecko
// then stops NSApp itself, so cancel AppKit's termination.
static NSApplicationTerminateReply ShouldTerminate(id __unused self,
                                                   SEL __unused cmd,
                                                   NSApplication* __unused
                                                       sender) {
  GeckoViewMacRequestQuit();
  return NSTerminateCancel;
}

void gv_request_quit(void) { GeckoViewMacRequestQuit(); }

void gv_replay_did_finish_launching(void) {
  // Gecko's startup already finished launching NSApp, so the embedder loop's
  // [NSApp run] never sends applicationDidFinishLaunching: to the delegate it
  // installed (tao's, which is what starts Tauri). Replay it once the loop
  // spins, by which point that delegate is in place.
  dispatch_async(dispatch_get_main_queue(), ^{
    id<NSApplicationDelegate> delegate = NSApp.delegate;
    class_replaceMethod([(id)delegate class],
                        @selector(applicationShouldTerminate:),
                        (IMP)ShouldTerminate, "Q@:@");
    if ([delegate respondsToSelector:@selector(applicationDidFinishLaunching:)]) {
      [delegate applicationDidFinishLaunching:
                    [NSNotification
                        notificationWithName:
                            NSApplicationDidFinishLaunchingNotification
                                      object:NSApp]];
    }
  });
}

void gv_set_hidden(void* handle, int hidden) {
  GVSession* session = (__bridge GVSession*)handle;
  session.view.hidden = hidden != 0;
}
