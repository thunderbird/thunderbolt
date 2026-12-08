/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// GeckoView for macOS behind a C API (geckoview_glue.h). The event bus is the
// same Objective-C port of the iOS Swift EventDispatcher as host-appkit.

#import <AppKit/AppKit.h>
#import <dlfcn.h>
#import <objc/runtime.h>

#import "GeckoView/GeckoViewMacBootstrap.h"
#import "GeckoView/GeckoViewSwiftSupport.h"

#include "geckoview_glue.h"

static gv_event_fn gOnEvent;
static NSString* gProfileName;
static NSString* gOpenInNewTabLabel = @"Open Link in New Tab";
static NSString* gCopyLinkLabel = @"Copy Link";

/// A menu item that runs a block.
@interface GVBlockMenuItem : NSMenuItem
@property(nonatomic, copy) void (^handler)(void);
@end

@implementation GVBlockMenuItem
- (instancetype)initWithTitle:(NSString*)title handler:(void (^)(void))handler {
  if ((self = [super initWithTitle:title action:@selector(fire:) keyEquivalent:@""])) {
    self.target = self;
    _handler = [handler copy];
  }
  return self;
}

- (void)fire:(id __unused)sender {
  self.handler();
}
@end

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

// Holds one session's Gecko view over the host's content. The host shows and
// hides this, while Gecko keeps showing and hiding its own view inside it (it
// shows the view once its chrome loads), so neither overrides the other.
// Clicks pass through everywhere but the Gecko view.
@interface GVContainerView : NSView
@end

@implementation GVContainerView
- (NSView*)hitTest:(NSPoint)point {
  NSView* hit = [super hitTest:point];
  return hit == self ? nil : hit;
}

// Gecko's view hands AppKit no menu and passes the right-click up the
// responder chain, where the webview below would show its own. The page's
// menu is GeckoView:ContextMenu's.
- (void)rightMouseDown:(NSEvent* __unused)event {
}

- (NSMenu*)menuForEvent:(NSEvent* __unused)event {
  return nil;
}
@end

@interface GVSession : NSObject
@property(nonatomic, strong) GVDispatcher* dispatcher;
@property(nonatomic, strong) id<GeckoViewWindow> geckoWindow;
@property(nonatomic, weak) NSView* webview;  // Tauri's WKWebView
@property(nonatomic, weak) NSWindow* hostWindow;
@property(nonatomic) NSRect frame;  // DOM rect; kept until the view exists
@property(nonatomic) BOOL hasFrame;
@property(nonatomic, strong) GVContainerView* container;
@end

static NSDictionary* SessionInitData(void) {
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
  return @{@"settings" : settings, @"modules" : modules};
}

@implementation GVSession

// GeckoView leaves the context menu to the embedder. Shown from the run loop,
// not inside Gecko's message dispatch, since the menu tracks the mouse modally.
- (void)showLinkMenu:(NSString*)uri {
  NSPoint where = NSEvent.mouseLocation;
  __weak GVSession* weakSelf = self;
  CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, ^{
    NSMenu* menu = [[NSMenu alloc] initWithTitle:@""];
    [menu addItem:[[GVBlockMenuItem alloc] initWithTitle:gOpenInNewTabLabel
                                                 handler:^{
                                                   [weakSelf emit:"newtab" value:uri];
                                                 }]];
    [menu addItem:[[GVBlockMenuItem alloc] initWithTitle:gCopyLinkLabel
                                                 handler:^{
                                                   [NSPasteboard.generalPasteboard clearContents];
                                                   [NSPasteboard.generalPasteboard setString:uri
                                                                                     forType:NSPasteboardTypeString];
                                                 }]];
    [menu popUpMenuPositioningItem:nil atLocation:where inView:nil];
  });
  CFRunLoopWakeUp(CFRunLoopGetMain());
}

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
    [self emit:"cangoback" value:[message[@"canGoBack"] boolValue] ? @"true" : @"false"];
    [self emit:"cangoforward" value:[message[@"canGoForward"] boolValue] ? @"true" : @"false"];
  } else if ([type isEqualToString:@"GeckoView:PageStart"]) {
    [self emit:"pagestart" value:nil];
  } else if ([type isEqualToString:@"GeckoView:ProgressChanged"]) {
    [self emit:"progress" value:[message[@"progress"] stringValue]];
  } else if ([type isEqualToString:@"GeckoView:PageStop"]) {
    [self emit:"pagestop" value:nil];
  } else if ([type isEqualToString:@"GeckoView:PageTitleChanged"]) {
    [self emit:"title" value:message[@"title"]];
  } else if ([type isEqualToString:@"GeckoView:SecurityChanged"]) {
    BOOL secure = [message[@"identity"][@"secure"] boolValue];
    [self emit:"security" value:secure ? @"secure" : @"insecure"];
  } else if ([type isEqualToString:@"GeckoView:ContextMenu"]) {
    NSString* uri = message[@"uri"];
    if ([uri isKindOfClass:NSString.class]) {
      [self showLinkMenu:uri];
    }
  } else if ([type isEqualToString:@"GeckoView:OpenInNewTab"]) {
    [self emit:"newtab" value:message[@"uri"]];
  } else if ([type isEqualToString:@"GeckoView:ContentCrash"] ||
             [type isEqualToString:@"GeckoView:ContentKill"]) {
    [self emit:"crash" value:nil];
  }
  [callback sendSuccess:nil];
}
@end

// Gecko's entry points, resolved from XUL when the first session opens, so an
// app that never opens the browser never loads Gecko.
static __typeof__(&GeckoViewMacStart) pStart;
static __typeof__(&GeckoViewMacRequestQuit) pRequestQuit;
static __typeof__(&GeckoViewOpenWindow) pOpenWindow;
static __typeof__(&GeckoViewMacEmbedView) pEmbedView;
static __typeof__(&GeckoViewMacSetViewFrame) pSetViewFrame;

typedef enum { GVStopped, GVStarting, GVRunning } GVState;
static GVState gState = GVStopped;
static NSMutableArray<GVSession*>* gPending;  // opened before Gecko was ready
static BOOL gQuitWhenReady;

static void OpenInGecko(GVSession* session);

void gv_init(gv_event_fn on_event, const char* profile_name) {
  gOnEvent = on_event;
  gProfileName = @(profile_name);
}

static void LoadXUL(void) {
  NSString* dir = NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent;
  NSString* path = [dir stringByAppendingPathComponent:@"XUL"];
  void* xul = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
  if (!xul) {
    NSLog(@"[host] couldn't load Gecko: %s", dlerror());
    abort();
  }
  pStart = dlsym(xul, "GeckoViewMacStart");
  pRequestQuit = dlsym(xul, "GeckoViewMacRequestQuit");
  pOpenWindow = dlsym(xul, "GeckoViewOpenWindow");
  pEmbedView = dlsym(xul, "GeckoViewMacEmbedView");
  pSetViewFrame = dlsym(xul, "GeckoViewMacSetViewFrame");
  if (!pStart || !pRequestQuit || !pOpenWindow || !pEmbedView || !pSetViewFrame) {
    NSLog(@"[host] XUL lacks the GeckoView for macOS entry points");
    abort();
  }
}

static void OnGeckoReady(void* __unused context) {
  gState = GVRunning;
  if (gQuitWhenReady) {
    pRequestQuit();
    return;
  }
  if (gOnEvent) {
    gOnEvent(NULL, "ready", "");
  }
  NSArray<GVSession*>* pending = gPending;
  gPending = nil;
  for (GVSession* session in pending) {
    OpenInGecko(session);
  }
}

// Installed on tao's app delegate once Gecko runs: Cmd-Q and logout go
// through [NSApp terminate:], and Gecko must run its quit, after which it
// stops NSApp itself. So start Gecko's quit and cancel AppKit's termination.
static NSApplicationTerminateReply ShouldTerminate(id __unused self,
                                                   SEL __unused cmd,
                                                   NSApplication* __unused
                                                       sender) {
  pRequestQuit();
  return NSTerminateCancel;
}

static void StartGecko(void) {
  gState = GVStarting;
  LoadXUL();

  // Keep the spike's profile out of the user's real Firefox profiles.
  NSString* profile =
      [NSTemporaryDirectory() stringByAppendingPathComponent:gProfileName];
  [NSFileManager.defaultManager createDirectoryAtPath:profile
                          withIntermediateDirectories:YES
                                           attributes:nil
                                                error:nil];

  class_replaceMethod([(id)NSApp.delegate class],
                      @selector(applicationShouldTerminate:),
                      (IMP)ShouldTerminate, "Q@:@");

  // -silent: no DefaultCLH startup window (see host-appkit/main.m).
  char* argv[] = {(char*)NSBundle.mainBundle.executablePath.fileSystemRepresentation,
                  (char*)"-silent", (char*)"-profile",
                  (char*)profile.fileSystemRepresentation, NULL};
  pStart(4, argv, [GVRuntime new], OnGeckoReady, NULL);
}

int gv_quit_if_running(void) {
  switch (gState) {
    case GVStopped:
      return 0;
    case GVStarting:
      gQuitWhenReady = YES;  // Gecko can't run its quit until it's up
      return 1;
    case GVRunning:
      pRequestQuit();
      return 1;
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

static void ApplyFrame(GVSession* session) {
  if (!session.geckoWindow || !session.hasFrame) {
    return;
  }
  // The frame is a DOM rect. The webview runs under the title bar and WebKit
  // insets the page by the safe area, so DOM y=0 is the inset's bottom edge.
  NSRect frame = session.frame;
  NSView* webview = session.webview;
  CGFloat top = frame.origin.y + webview.safeAreaInsets.top;
  CGFloat webviewY = webview.isFlipped
                         ? top
                         : webview.bounds.size.height - top - frame.size.height;
  NSRect inWebview = NSMakeRect(frame.origin.x, webviewY, frame.size.width,
                                frame.size.height);
  pSetViewFrame(session.geckoWindow,
                [webview convertRect:inWebview
                              toView:session.container]);
}

static void OpenInGecko(GVSession* session) {
  NSWindow* window = session.hostWindow;
  // Lets a test capture just this window: screencapture -l<id>.
  NSLog(@"[host] window id %ld, NSApp is %@, delegate %@",
        (long)window.windowNumber, NSApp.className,
        NSStringFromClass([(id)NSApp.delegate class]));
  NSString* sessionId =
      [[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-"
                                                          withString:@""];
  // Private: like Thunderbolt's current in-app browser, nothing persists.
  session.geckoWindow = pOpenWindow(sessionId, session.dispatcher,
                                    SessionInitData(), true);
  pEmbedView(session.geckoWindow, session.container);
  ApplyFrame(session);
  [session.dispatcher dispatch:@"GeckoView:SetActive" message:@{@"active" : @YES}];
}

void* gv_open(void* ns_window, const char* url) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  GVSession* session = [GVSession new];
  session.hostWindow = window;
  session.webview = FindWebView(window.contentView);
  NSView* content = window.contentView;
  session.container = [[GVContainerView alloc] initWithFrame:content.bounds];
  session.container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [content addSubview:session.container positioned:NSWindowAbove relativeTo:nil];
  session.dispatcher = [GVDispatcher new];
  session.dispatcher.listenedTypes = [NSSet setWithArray:@[
    @"GeckoView:LocationChange", @"GeckoView:OnLoadRequest",
    @"GeckoView:PageStart", @"GeckoView:PageStop",
    @"GeckoView:ProgressChanged", @"GeckoView:SecurityChanged",
    @"GeckoView:PageTitleChanged", @"GeckoView:ContentCrash",
    @"GeckoView:ContentKill", @"GeckoView:ContextMenu",
    @"GeckoView:OpenInNewTab"
  ]];
  __weak GVSession* weakSession = session;
  session.dispatcher.handler =
      ^(NSString* type, NSDictionary* message, id<EventCallback> callback) {
        [weakSession handle:type message:message callback:callback];
      };
  // Queued in the dispatcher until Gecko activates the session.
  gv_load((__bridge void*)session, url);

  switch (gState) {
    case GVRunning:
      OpenInGecko(session);
      break;
    case GVStopped:
      gPending = [NSMutableArray arrayWithObject:session];
      StartGecko();
      break;
    case GVStarting:
      [gPending addObject:session];
      break;
  }
  return (__bridge_retained void*)session;
}

void gv_set_frame(void* handle, double x, double y, double width,
                  double height) {
  GVSession* session = (__bridge GVSession*)handle;
  session.frame = NSMakeRect(x, y, width, height);
  session.hasFrame = YES;
  ApplyFrame(session);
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

void gv_set_hidden(void* handle, int hidden) {
  GVSession* session = (__bridge GVSession*)handle;
  session.container.hidden = hidden != 0;
}

void gv_close(void* handle) {
  GVSession* session = (__bridge_transfer GVSession*)handle;
  [gPending removeObject:session];
  [session.geckoWindow close];
  session.geckoWindow = nil;
  [session.container removeFromSuperview];
}

void gv_set_menu_labels(const char* open_in_new_tab, const char* copy_link) {
  gOpenInNewTabLabel = @(open_in_new_tab);
  gCopyLinkLabel = @(copy_link);
}

void gv_go_back(void* handle) {
  GVSession* session = (__bridge GVSession*)handle;
  [session.dispatcher dispatch:@"GeckoView:GoBack" message:@{@"userInteraction" : @YES}];
}

void gv_go_forward(void* handle) {
  GVSession* session = (__bridge GVSession*)handle;
  [session.dispatcher dispatch:@"GeckoView:GoForward" message:@{@"userInteraction" : @YES}];
}

void gv_reload(void* handle) {
  GVSession* session = (__bridge GVSession*)handle;
  [session.dispatcher dispatch:@"GeckoView:Reload" message:@{@"flags" : @0}];
}

void gv_stop(void* handle) {
  GVSession* session = (__bridge GVSession*)handle;
  [session.dispatcher dispatch:@"GeckoView:Stop" message:@{}];
}
