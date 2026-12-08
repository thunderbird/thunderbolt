/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// GeckoView for macOS behind a C API (geckoview_glue.h). The event bus is the
// same Objective-C port of the iOS Swift EventDispatcher as host-appkit.

#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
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
// The id Gecko knows the session by, and names its window after.
@property(nonatomic, copy) NSString* geckoSessionId;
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

// Prompts, <select>, file pickers, permissions and new windows; see "Prompts"
// at the end of the file.
@interface GVSession (Prompts)
- (BOOL)handlePrompt:(NSString*)type
             message:(NSDictionary*)message
            callback:(id<EventCallback>)callback;
@end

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
  if ([self handlePrompt:type message:message callback:callback]) {
    return;
  }
  if ([type isEqualToString:@"GeckoView:OnLoadRequest"]) {
    [callback sendSuccess:@NO];  // allow every load: the reply is "handled"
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
  // Private: like Thunderbolt's current in-app browser, nothing persists.
  session.geckoWindow = pOpenWindow(session.geckoSessionId, session.dispatcher,
                                    SessionInitData(), true);
  pEmbedView(session.geckoWindow, session.container);
  ApplyFrame(session);
  [session.dispatcher dispatch:@"GeckoView:SetActive" message:@{@"active" : @YES}];
}

// LoadUri's flags bit for GeckoSession.LOAD_FLAGS_EXTERNAL.
static const NSInteger kLoadFlagsExternal = 1 << 2;

void* gv_open(void* ns_window, const char* url, void* opener, int from_page) {
  NSWindow* window = (__bridge NSWindow*)ns_window;
  GVSession* session = [GVSession new];
  session.geckoSessionId =
      [[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-"
                                                          withString:@""];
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
    @"GeckoView:OpenInNewTab", @"GeckoView:Prompt",
    @"GeckoView:Prompt:Dismiss", @"GeckoView:ContentPermission",
    @"GeckoView:MediaPermission", @"GeckoView:AndroidPermission",
    @"GeckoView:MediaRecordingStatusChanged"
  ]];
  __weak GVSession* weakSession = session;
  session.dispatcher.handler =
      ^(NSString* type, NSDictionary* message, id<EventCallback> callback) {
        [weakSession handle:type message:message callback:callback];
      };
  // Queued in the dispatcher until Gecko activates the session. A load with
  // no referrer gets the system principal (GeckoViewNavigation), which is
  // right for what the user or the host asked for, but a page asking for a new
  // tab must not get it: its tab loads with the opener's principal, or, the
  // opener gone, a null one, so Gecko's usual checks (no file:, about: or
  // chrome: from the web) still apply.
  NSMutableDictionary* load = [@{
    @"uri" : @(url),
    @"flags" : @0,
    @"headerFilter" : @1,  // HEADER_FILTER_CORS_SAFELISTED
  } mutableCopy];
  if (opener) {
    load[@"referrerSessionId"] = ((__bridge GVSession*)opener).geckoSessionId;
  } else if (from_page) {
    load[@"flags"] = @(kLoadFlagsExternal);
  }
  [session.dispatcher dispatch:@"GeckoView:LoadUri" message:load];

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

// MARK: - Prompts
//
// GeckoView leaves dialogs to the embedder: GeckoViewPrompter sends
// "GeckoView:Prompt" with {prompt: {id, type, title, msg, ...}} and waits for
// the reply (GeckoViewPrompt.sys.mjs, PromptCollection.sys.mjs). A nil reply
// dismisses. Dialogs are sheets on the host window and <select> is a menu at
// the pointer, both shown from the run loop, never inside Gecko's dispatch.

static NSMutableDictionary<NSString*, NSString*>* gLabels;
typedef void (^GVReply)(id result);

// Open prompts by id, for GeckoView:Prompt:Dismiss: @[NSAlert or NSMenu, GVReply].
static NSMutableDictionary<NSString*, NSArray*>* gOpenPrompts;

static NSString* Label(NSString* key, NSString* fallback) {
  return gLabels[key] ?: fallback;
}

void gv_set_label(const char* key, const char* value) {
  if (!gLabels) {
    gLabels = [NSMutableDictionary dictionary];
  }
  gLabels[@(key)] = @(value);
}

static NSArray<UTType*>* ContentTypes(NSArray* accept);
static NSString* OriginOf(id uri);

static NSString* NonEmptyString(id value) {
  return [value isKindOfClass:NSString.class] && [value length] ? value : nil;
}

static void PerformOnRunLoop(void (^block)(void)) {
  CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, block);
  CFRunLoopWakeUp(CFRunLoopGetMain());
}

static void TrackPrompt(NSString* promptId, id ui, GVReply reply) {
  if (!gOpenPrompts) {
    gOpenPrompts = [NSMutableDictionary dictionary];
  }
  gOpenPrompts[promptId] = @[ ui, reply ];
}

static NSTextField* PromptField(BOOL secure, NSString* value, NSString* placeholder) {
  NSTextField* field = secure ? [NSSecureTextField new] : [NSTextField new];
  field.stringValue = value ?: @"";
  field.placeholderString = placeholder;
  field.translatesAutoresizingMaskIntoConstraints = NO;
  [field.widthAnchor constraintEqualToConstant:260].active = YES;
  return field;
}

/// Adds a <select>'s items (GeckoViewPrompt _generateSelectItems) to `menu`;
/// returns the selected option's item.
static NSMenuItem* AddChoices(NSMenu* menu, NSArray* items, NSInteger indent,
                              void (^pick)(NSString* choiceId)) {
  NSMenuItem* selected = nil;
  for (NSDictionary* item in items) {
    if ([item[@"separator"] boolValue]) {
      [menu addItem:NSMenuItem.separatorItem];
      continue;
    }
    NSString* title = NonEmptyString(item[@"label"]) ?: @" ";
    NSArray* children = item[@"items"];
    if ([children isKindOfClass:NSArray.class]) {
      NSMenuItem* header = [[NSMenuItem alloc] initWithTitle:title action:nil keyEquivalent:@""];
      header.enabled = NO;
      header.indentationLevel = indent;
      [menu addItem:header];
      selected = AddChoices(menu, children, indent + 1, pick) ?: selected;
      continue;
    }
    NSString* choiceId = item[@"id"];
    GVBlockMenuItem* option = [[GVBlockMenuItem alloc] initWithTitle:title
                                                             handler:^{
                                                               pick(choiceId);
                                                             }];
    option.enabled = ![item[@"disabled"] boolValue];
    option.indentationLevel = indent;
    if ([item[@"selected"] boolValue]) {
      option.state = NSControlStateValueOn;
      selected = option;
    }
    [menu addItem:option];
  }
  return selected;
}

@implementation GVSession (Prompts)

- (BOOL)handlePrompt:(NSString*)type
             message:(NSDictionary*)message
            callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:Prompt"]) {
    [self showPrompt:message[@"prompt"] callback:callback];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:Prompt:Dismiss"]) {
    // The page navigated, or the <select> lost focus.
    NSArray* open = gOpenPrompts[message[@"id"]];
    id ui = open.firstObject;
    if ([ui isKindOfClass:NSAlert.class] || [ui isKindOfClass:NSWindow.class]) {
      NSWindow* sheet = [ui isKindOfClass:NSAlert.class] ? [ui window] : ui;
      [sheet.sheetParent endSheet:sheet returnCode:NSModalResponseAbort];
    } else if ([ui isKindOfClass:NSMenu.class]) {
      [ui cancelTracking];
    }
    if (open) {
      ((GVReply)open.lastObject)(nil);  // no-op if the sheet already replied
    }
    [callback sendSuccess:nil];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:OnLoadRequest"]) {
    return [self handleNewWindowRequest:message callback:callback];
  }
  return [self handlePermission:type message:message callback:callback];
}

// window.open, target=_blank and other loads into a new window ask here first
// (LoadURIDelegate). The host's tabs are its own, so the URL opens in a new
// tab the way Command-click does, and the reply "handled" makes the page's
// window.open return null. Same-window loads are left to the caller.
- (BOOL)handleNewWindowRequest:(NSDictionary*)message
                      callback:(id<EventCallback>)callback {
  // nsIBrowserDOMWindow: OPEN_NEWWINDOW 2, OPEN_NEWTAB 3,
  // OPEN_NEWTAB_BACKGROUND 5, OPEN_NEWTAB_FOREGROUND 6.
  NSInteger where = [message[@"where"] integerValue];
  if (where != 2 && where != 3 && where != 5 && where != 6) {
    return NO;
  }
  NSString* uri = NonEmptyString(message[@"uri"]);
  // A blank window the opener means to script has nothing to show in a tab.
  if (uri && ![uri isEqualToString:@"about:blank"]) {
    [self emit:"newtab" value:uri];
  }
  [callback sendSuccess:@YES];
  return YES;
}

- (void)showPrompt:(NSDictionary*)prompt callback:(id<EventCallback>)callback {
  NSString* promptId = prompt[@"id"];
  NSString* kind = prompt[@"type"];
  __block id<EventCallback> pending = callback;
  GVReply reply = ^(id result) {
    if (!pending) {
      return;
    }
    [pending sendSuccess:result];
    pending = nil;
    [gOpenPrompts removeObjectForKey:promptId];
  };

  if ([kind isEqualToString:@"choice"]) {
    [self showChoiceMenu:prompt promptId:promptId reply:reply];
  } else if ([kind isEqualToString:@"popup"] || [kind isEqualToString:@"redirect"]) {
    // Gecko only asks about popups its blocker stopped: ones the user didn't
    // start. Keep them blocked, as Firefox does until the user opts in.
    [self emit:"popupblocked" value:prompt[@"targetUri"]];
    reply(@{@"response" : @NO});
  } else if ([@[ @"alert", @"button", @"text", @"auth", @"beforeUnload", @"repost" ]
                 containsObject:kind]) {
    [self showAlert:prompt promptId:promptId reply:reply];
  } else if ([kind isEqualToString:@"file"]) {
    [self showFilePanel:prompt promptId:promptId reply:reply];
  } else {
    // datetime, color, share, ...: not implemented, so dismissed.
    reply(nil);
  }
}

// <input type=file>, as an open panel on the host window. Gecko only asks
// after a user click (FilePickerDelegate checks canOpenModalPicker) and reads
// the chosen paths itself, in this process; the page gets File objects for
// exactly what the user picked, never a path it chose.
- (void)showFilePanel:(NSDictionary*)prompt promptId:(NSString*)promptId reply:(GVReply)reply {
  NSString* mode = prompt[@"mode"];
  NSOpenPanel* panel = [NSOpenPanel openPanel];
  panel.canChooseFiles = ![mode isEqualToString:@"folder"];
  panel.canChooseDirectories = [mode isEqualToString:@"folder"];
  panel.allowsMultipleSelection = [mode isEqualToString:@"multiple"];
  panel.message = NonEmptyString(prompt[@"title"]) ?: @"";
  NSArray<UTType*>* types = ContentTypes(prompt[@"mimeTypes"]);
  if (types.count && panel.canChooseFiles) {
    panel.allowedContentTypes = types;
  }

  TrackPrompt(promptId, panel, reply);
  NSWindow* window = self.hostWindow;
  PerformOnRunLoop(^{
    if (!gOpenPrompts[promptId]) {
      return;
    }
    [panel beginSheetModalForWindow:window
                  completionHandler:^(NSModalResponse response) {
                    if (response != NSModalResponseOK) {
                      reply(nil);
                      return;
                    }
                    NSMutableArray* files = [NSMutableArray array];
                    for (NSURL* url in panel.URLs) {
                      [files addObject:url.path];
                    }
                    reply(@{@"files" : files});
                  }];
  });
}

/// The panel's file types for an `accept` list ("image/*", ".pdf",
/// "application/pdf"); empty when any entry has no known type, so the panel
/// doesn't hide files the page meant to allow.
static NSArray<UTType*>* ContentTypes(NSArray* accept) {
  if (![accept isKindOfClass:NSArray.class]) {
    return @[];
  }
  NSDictionary* wildcards = @{
    @"image/*" : UTTypeImage,
    @"audio/*" : UTTypeAudio,
    @"video/*" : UTTypeMovie,
    @"text/*" : UTTypeText,
  };
  NSMutableArray<UTType*>* types = [NSMutableArray array];
  for (NSString* entry in accept) {
    if (![entry isKindOfClass:NSString.class]) {
      return @[];
    }
    NSString* token = entry.lowercaseString;
    UTType* type = wildcards[token];
    if (!type) {
      type = [token hasPrefix:@"."] ? [UTType typeWithFilenameExtension:[token substringFromIndex:1]]
                                    : [UTType typeWithMIMEType:token];
    }
    if (!type) {
      return @[];
    }
    [types addObject:type];
  }
  return types;
}

// MARK: Permissions
//
// Gecko asks the embedder before a page gets a device or a capability:
// GeckoView:ContentPermission (location, notifications, storage access, ...;
// reply nsIPermissionManager ALLOW_ACTION 1 or DENY_ACTION 2, which Gecko
// remembers for the site), GeckoView:MediaPermission (camera and microphone,
// asked on every getUserMedia; reply the chosen {video, audio} device ids or
// nil), and GeckoView:AndroidPermission (the app-level grant; on macOS the
// system asks the user itself, through TCC, on first use). Camera, microphone
// and location are asked of the user, with the site's origin shown; anything
// else is denied without asking, so no capability reaches a page unless the
// user agreed to it here.

static const NSInteger kPermissionAllow = 1;
static const NSInteger kPermissionDeny = 2;

/// "scheme://host[:port]" for a page URL, the part a permission belongs to.
static NSString* OriginOf(id uri) {
  NSURL* url = [uri isKindOfClass:NSString.class] ? [NSURL URLWithString:uri] : nil;
  if (!url.scheme || !url.host) {
    return NonEmptyString(uri) ?: @"";
  }
  NSString* port = url.port ? [NSString stringWithFormat:@":%@", url.port] : @"";
  return [NSString stringWithFormat:@"%@://%@%@", url.scheme, url.host, port];
}

- (BOOL)handlePermission:(NSString*)type
                 message:(NSDictionary*)message
                callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:ContentPermission"]) {
    if (![message[@"perm"] isEqual:@"geolocation"]) {
      [callback sendSuccess:@(kPermissionDeny)];
      return YES;
    }
    [self askPermission:Label(@"locationTitle", @"Allow this site to see your location?")
                 origin:OriginOf(message[@"uri"])
                  reply:^(BOOL allowed) {
                    [callback sendSuccess:@(allowed ? kPermissionAllow : kPermissionDeny)];
                  }];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:MediaPermission"]) {
    [self askMediaPermission:message callback:callback];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:AndroidPermission"]) {
    NSSet* osGated = [NSSet setWithArray:@[
      @"android.permission.CAMERA", @"android.permission.RECORD_AUDIO",
      @"android.permission.ACCESS_FINE_LOCATION"
    ]];
    NSArray* perms = message[@"perms"];
    BOOL granted = [perms isKindOfClass:NSArray.class] &&
                   [[NSSet setWithArray:perms] isSubsetOfSet:osGated];
    [callback sendSuccess:@(granted)];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:MediaRecordingStatusChanged"]) {
    // macOS shows its own camera and microphone indicators in the menu bar.
    [callback sendSuccess:nil];
    return YES;
  }
  return NO;
}

- (void)askMediaPermission:(NSDictionary*)message callback:(id<EventCallback>)callback {
  NSArray* video = [message[@"video"] isKindOfClass:NSArray.class] ? message[@"video"] : nil;
  NSArray* audio = [message[@"audio"] isKindOfClass:NSArray.class] ? message[@"audio"] : nil;
  if (!video.count && !audio.count) {
    [callback sendSuccess:nil];
    return;
  }
  NSString* title = video.count && audio.count
                        ? Label(@"cameraAndMicrophoneTitle",
                                @"Allow this site to use your camera and microphone?")
                    : video.count ? Label(@"cameraTitle", @"Allow this site to use your camera?")
                                  : Label(@"microphoneTitle",
                                          @"Allow this site to use your microphone?");
  [self askPermission:title
               origin:OriginOf(message[@"uri"])
                reply:^(BOOL allowed) {
                  if (!allowed) {
                    [callback sendSuccess:nil];
                    return;
                  }
                  // The system's default device is first; there's no device picker.
                  NSMutableDictionary* devices = [NSMutableDictionary dictionary];
                  devices[@"video"] = video.firstObject[@"rawId"];
                  devices[@"audio"] = audio.firstObject[@"rawId"];
                  [callback sendSuccess:devices];
                }];
}

/// A sheet on the host window naming the site; "Don't Allow" is the default
/// button, so Return or Escape never grants anything.
- (void)askPermission:(NSString*)title origin:(NSString*)origin reply:(void (^)(BOOL))reply {
  NSAlert* alert = [NSAlert new];
  alert.messageText = title;
  alert.informativeText = origin;
  NSButton* deny = [alert addButtonWithTitle:Label(@"dontAllow", @"Don’t Allow")];
  deny.keyEquivalent = @"\r";
  [alert addButtonWithTitle:Label(@"allow", @"Allow")].keyEquivalent = @"";
  NSWindow* window = self.hostWindow;
  PerformOnRunLoop(^{
    [alert beginSheetModalForWindow:window
                  completionHandler:^(NSModalResponse response) {
                    reply(response == NSAlertSecondButtonReturn);
                  }];
  });
}

- (void)showAlert:(NSDictionary*)prompt promptId:(NSString*)promptId reply:(GVReply)reply {
  NSString* kind = prompt[@"type"];
  NSString* title = NonEmptyString(prompt[@"title"]);
  NSString* text = NonEmptyString(prompt[@"msg"]);
  NSAlert* alert = [NSAlert new];
  alert.messageText = title ?: text ?: @"";
  alert.informativeText = title ? text ?: @"" : @"";

  NSString* ok = Label(@"ok", @"OK");
  NSString* cancel = Label(@"cancel", @"Cancel");
  // The Gecko answer for each button, in the order they are added.
  NSMutableArray* answers = [NSMutableArray array];
  NSArray<NSTextField*>* fields = @[];
  // The reply when the alert is closed without a button.
  id cancelled = nil;

  if ([kind isEqualToString:@"alert"]) {
    [alert addButtonWithTitle:ok];
    [answers addObject:@{}];
    cancelled = @{};
  } else if ([kind isEqualToString:@"button"]) {
    // btnTitle[i] is the positive (0), neutral (1) and negative (2) button:
    // "ok", "cancel", "yes", "no", "custom" (btnCustomTitle[i]) or null.
    NSArray* titles = prompt[@"btnTitle"];
    NSArray* customTitles = prompt[@"btnCustomTitle"];
    NSDictionary* standard = @{
      @"ok" : ok,
      @"cancel" : cancel,
      @"yes" : Label(@"yes", @"Yes"),
      @"no" : Label(@"no", @"No"),
    };
    for (NSNumber* index in @[ @0, @1, @2 ]) {
      NSString* name = NonEmptyString(titles[index.integerValue]);
      NSString* buttonTitle = [name isEqualToString:@"custom"]
                                  ? NonEmptyString(customTitles[index.integerValue])
                                  : name ? standard[name] : nil;
      if (!buttonTitle) {
        continue;
      }
      NSButton* button = [alert addButtonWithTitle:buttonTitle];
      if (index.integerValue == 2) {
        button.keyEquivalent = @"\e";
      }
      [answers addObject:@{@"button" : index}];
    }
  } else if ([kind isEqualToString:@"text"]) {
    fields = @[ PromptField(NO, NonEmptyString(prompt[@"value"]), nil) ];
    [alert addButtonWithTitle:ok];
    [alert addButtonWithTitle:cancel].keyEquivalent = @"\e";
    [answers addObjectsFromArray:@[ @"text", @{} ]];
    cancelled = @{};
  } else if ([kind isEqualToString:@"auth"]) {
    NSDictionary* options = prompt[@"options"];
    BOOL passwordOnly = [prompt[@"mode"] isEqualToString:@"password"];
    NSTextField* password = PromptField(YES, NonEmptyString(options[@"password"]),
                                        Label(@"password", @"Password"));
    fields = passwordOnly ? @[ password ]
                          : @[ PromptField(NO, NonEmptyString(options[@"username"]),
                                           Label(@"username", @"Username")),
                               password ];
    [alert addButtonWithTitle:Label(@"signIn", @"Sign In")];
    [alert addButtonWithTitle:cancel].keyEquivalent = @"\e";
    [answers addObjectsFromArray:@[ @"auth", @{} ]];
    cancelled = @{};
  } else {
    BOOL unload = [kind isEqualToString:@"beforeUnload"];
    alert.messageText = unload ? Label(@"beforeUnloadTitle", @"Leave this page?")
                               : Label(@"repostTitle", @"Resend information?");
    alert.informativeText =
        unload ? Label(@"beforeUnloadMessage", @"Information you’ve entered may not be saved.")
               : Label(@"repostMessage",
                       @"To show this page, the information you sent before must be sent "
                       @"again, which repeats any action it took, such as a purchase.");
    [alert addButtonWithTitle:unload ? Label(@"leavePage", @"Leave Page")
                                     : Label(@"resend", @"Resend")];
    [alert addButtonWithTitle:unload ? Label(@"stayOnPage", @"Stay on Page") : cancel]
        .keyEquivalent = @"\e";
    [answers addObjectsFromArray:@[ @{@"allow" : @YES}, @{@"allow" : @NO} ]];
    cancelled = @{@"allow" : @NO};
  }

  if (fields.count) {
    NSStackView* stack = [NSStackView stackViewWithViews:fields];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.spacing = 8;
    [stack setFrameSize:stack.fittingSize];
    alert.accessoryView = stack;
    alert.window.initialFirstResponder = fields.firstObject;
  }
  BOOL hasCheck = [prompt[@"hasCheck"] boolValue];
  if (hasCheck) {
    alert.showsSuppressionButton = YES;
    alert.suppressionButton.title = NonEmptyString(prompt[@"checkMsg"]) ?: @"";
    alert.suppressionButton.state =
        [prompt[@"checkValue"] boolValue] ? NSControlStateValueOn : NSControlStateValueOff;
  }

  TrackPrompt(promptId, alert, reply);
  NSWindow* window = self.hostWindow;
  PerformOnRunLoop(^{
    if (!gOpenPrompts[promptId]) {
      return;  // dismissed before it showed
    }
    [alert beginSheetModalForWindow:window
                  completionHandler:^(NSModalResponse response) {
                    if (response == NSModalResponseAbort) {
                      reply(nil);
                      return;
                    }
                    NSInteger index = response - NSAlertFirstButtonReturn;
                    id answer = index >= 0 && index < (NSInteger)answers.count ? answers[index]
                                                                              : cancelled;
                    if ([answer isEqual:@"text"]) {
                      answer = @{@"text" : fields[0].stringValue};
                    } else if ([answer isEqual:@"auth"]) {
                      answer = @{
                        @"username" : fields.count > 1 ? fields[0].stringValue : @"",
                        @"password" : fields.lastObject.stringValue,
                      };
                    }
                    if (hasCheck && answer) {
                      NSMutableDictionary* withCheck = [answer mutableCopy];
                      withCheck[@"checkValue"] =
                          @(alert.suppressionButton.state == NSControlStateValueOn);
                      answer = withCheck;
                    }
                    reply(answer);
                  }];
  });
}

// A <select> dropdown, as a native menu with the selected option under the
// pointer. GeckoView also sends choice prompts for clicks on a list box
// (size > 1 or multiple) outside its options, which desktop Gecko handles
// inline; a multiple select never drops down, so its prompt is dismissed.
- (void)showChoiceMenu:(NSDictionary*)prompt promptId:(NSString*)promptId reply:(GVReply)reply {
  if ([prompt[@"mode"] isEqualToString:@"multiple"]) {
    reply(nil);
    return;
  }
  NSMenu* menu = [[NSMenu alloc] initWithTitle:@""];
  menu.autoenablesItems = NO;
  NSMenuItem* selected = AddChoices(menu, prompt[@"choices"], 0, ^(NSString* choiceId) {
    reply(@{@"choices" : @[ choiceId ]});
  });
  TrackPrompt(promptId, menu, reply);
  NSPoint where = NSEvent.mouseLocation;
  PerformOnRunLoop(^{
    if (!gOpenPrompts[promptId]) {
      return;
    }
    if (![menu popUpMenuPositioningItem:selected atLocation:where inView:nil]) {
      reply(nil);
    }
  });
}
@end
