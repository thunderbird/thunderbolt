/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Stage 2 host: the smallest AppKit app that embeds GeckoView for macOS.
// It boots Gecko in-process, opens one session, puts Gecko's NSView inside a
// window it owns, and loads $GV_URL (default https://example.com).
//
// The event bus is a straight Objective-C port of
// mobile/ios/GeckoTestBrowser/GeckoView/EventDispatcher.swift.

#import <AppKit/AppKit.h>

#import "GeckoView/GeckoViewMacBootstrap.h"
#import "GeckoView/GeckoViewSwiftSupport.h"

typedef void (^HostEventHandler)(NSString* type, NSDictionary* message,
                                 id<EventCallback> callback);

@interface HostDispatcher : NSObject <SwiftEventDispatcher>
@property(nonatomic, copy) HostEventHandler handler;
@property(nonatomic, copy) NSSet<NSString*>* listenedTypes;
- (void)dispatch:(NSString*)type message:(NSDictionary*)message;
@end

@implementation HostDispatcher {
  id<GeckoEventDispatcher> _gecko;
  NSMutableArray* _queue;  // nil once activated
}

- (instancetype)init {
  if ((self = [super init])) {
    _queue = [NSMutableArray array];
    _listenedTypes = [NSSet set];
  }
  return self;
}

- (void)dispatch:(NSString*)type message:(NSDictionary*)message {
  NSLog(@"[host → gecko] %p %@ (%@)", self, type,
        _queue ? @"queued" : @"sent");
  if (_queue) {
    [_queue addObject:@[ type, message ?: [NSNull null] ]];
    return;
  }
  [_gecko dispatchToGecko:type message:message callback:nil];
}

// SwiftEventDispatcher

- (void)attach:(id<GeckoEventDispatcher>)gecko {
  _gecko = gecko;
}

- (void)dispatchToSwift:(NSString*)type
                message:(id)message
               callback:(id<EventCallback>)callback {
  NSLog(@"[gecko → host] %@ %@", type, message);
  if (self.handler) {
    self.handler(type, message, callback);
  }
}

- (BOOL)hasListener:(NSString*)type {
  return [self.listenedTypes containsObject:type];
}

- (void)activate {
  NSLog(@"[host] dispatcher %p activated, draining %lu queued message(s)",
        self, (unsigned long)_queue.count);
  NSArray* queued = _queue;
  _queue = nil;
  for (NSArray* event in queued) {
    id message = event[1] == [NSNull null] ? nil : event[1];
    [_gecko dispatchToGecko:event[0] message:message callback:nil];
  }
}
@end

@interface HostRuntime : NSObject <SwiftGeckoViewRuntime>
@end

@implementation HostRuntime {
  HostDispatcher* _runtimeDispatcher;
  NSMutableDictionary<NSString*, HostDispatcher*>* _named;
}

- (instancetype)init {
  if ((self = [super init])) {
    _runtimeDispatcher = [HostDispatcher new];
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
    _named[key] = [HostDispatcher new];
  }
  return _named[key];
}
@end

// One browser window: a status line on top, Gecko's view filling the rest.
@interface BrowserController : NSObject
@property(nonatomic, strong) NSWindow* window;
@property(nonatomic, strong) NSTextField* status;
@property(nonatomic, strong) HostDispatcher* session;
@property(nonatomic, strong) id<GeckoViewWindow> geckoWindow;
@end

@implementation BrowserController

- (void)openURL:(NSString*)url {
  NSRect frame = NSMakeRect(120, 120, 1100, 800);
  self.window = [[NSWindow alloc]
      initWithContentRect:frame
                styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                          NSWindowStyleMaskResizable |
                          NSWindowStyleMaskMiniaturizable
                  backing:NSBackingStoreBuffered
                    defer:NO];
  self.window.title = @"GeckoView for macOS — host-appkit";
  self.window.releasedWhenClosed = NO;

  NSView* content = self.window.contentView;
  const CGFloat barHeight = 28;

  self.status = [NSTextField labelWithString:url];
  self.status.frame = NSMakeRect(8, content.bounds.size.height - barHeight + 6,
                                 content.bounds.size.width - 16, 16);
  self.status.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin;
  [content addSubview:self.status];

  NSView* container = [[NSView alloc]
      initWithFrame:NSMakeRect(0, 0, content.bounds.size.width,
                               content.bounds.size.height - barHeight)];
  container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [content addSubview:container];

  self.session = [HostDispatcher new];
  self.session.listenedTypes = [NSSet setWithArray:@[
    @"GeckoView:LocationChange", @"GeckoView:OnLoadRequest",
    @"GeckoView:PageStart", @"GeckoView:PageStop",
    @"GeckoView:ProgressChanged", @"GeckoView:SecurityChanged",
    @"GeckoView:PageTitleChanged", @"GeckoView:ContentCrash",
    @"GeckoView:ContentKill"
  ]];
  __weak BrowserController* weakSelf = self;
  self.session.handler =
      ^(NSString* type, NSDictionary* message, id<EventCallback> callback) {
        [weakSelf handleEvent:type message:message callback:callback];
      };

  // Nullable settings must be present as null: GeckoView's JS checks
  // `!== null`, so a missing key (undefined) is rejected.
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
  self.geckoWindow = GeckoViewOpenWindow(
      sessionId, self.session,
      @{@"settings" : settings, @"modules" : modules}, false);

  NSView* geckoView = [self.geckoWindow view];
  NSWindow* geckoOwnWindow = geckoView.window;
  NSLog(@"[host] Gecko view %@ in Gecko window %@", geckoView, geckoOwnWindow);

  [geckoView removeFromSuperview];
  geckoView.frame = container.bounds;
  geckoView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [container addSubview:geckoView];
  [geckoOwnWindow orderOut:nil];

  // Gecko still sizes the widget from its own (off-screen) NSWindow, so keep
  // that window's content size in step with the container. Spike-only: a real
  // embedding mode should take the size from the host view.
  geckoOwnWindow.contentSize = container.bounds.size;
  container.postsFrameChangedNotifications = YES;
  [NSNotificationCenter.defaultCenter
      addObserverForName:NSViewFrameDidChangeNotification
                  object:container
                   queue:nil
              usingBlock:^(NSNotification* note) {
                geckoOwnWindow.contentSize = container.bounds.size;
                geckoView.frame = container.bounds;
              }];

  [self.window makeKeyAndOrderFront:nil];
  [self.window makeFirstResponder:geckoView];
  // Lets a test capture just this window: screencapture -l<id>.
  NSLog(@"[host] window id %ld", (long)self.window.windowNumber);

  [self.session dispatch:@"GeckoView:SetActive" message:@{@"active" : @YES}];
  [self.session dispatch:@"GeckoView:LoadUri"
                 message:@{
                   @"uri" : url,
                   @"flags" : @0,
                   @"headerFilter" : @1,  // HEADER_FILTER_CORS_SAFELISTED
                 }];
}

- (void)handleEvent:(NSString*)type
            message:(NSDictionary*)message
           callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:OnLoadRequest"]) {
    [callback sendSuccess:@YES];  // allow every load
    return;
  }
  if ([type isEqualToString:@"GeckoView:LocationChange"] &&
      [message[@"isTopLevel"] boolValue]) {
    self.status.stringValue = message[@"uri"] ?: @"";
  } else if ([type isEqualToString:@"GeckoView:PageTitleChanged"]) {
    self.window.title = message[@"title"] ?: @"";
  } else if ([type isEqualToString:@"GeckoView:SecurityChanged"]) {
    NSLog(@"[host] security: %@", message[@"identity"]);
  } else if ([type isEqualToString:@"GeckoView:ContentCrash"] ||
             [type isEqualToString:@"GeckoView:ContentKill"]) {
    self.status.stringValue = @"Content process crashed";
  }
  [callback sendSuccess:nil];
}
@end

static BrowserController* gBrowser;

int main(int argc, char** argv) {
  @autoreleasepool {
    NSString* url = NSProcessInfo.processInfo.environment[@"GV_URL"]
                        ?: @"https://example.com";

    // Keep the spike's profile out of the user's real Firefox profiles.
    NSString* profile = [NSTemporaryDirectory()
        stringByAppendingPathComponent:@"geckoview-macos-spike-profile"];
    [NSFileManager.defaultManager createDirectoryAtPath:profile
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];

    [NSNotificationCenter.defaultCenter
        addObserverForName:NSApplicationDidFinishLaunchingNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification* note) {
                  [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
                  [NSApp activateIgnoringOtherApps:YES];
                  gBrowser = [BrowserController new];
                  [gBrowser openURL:url];
                }];

    // -silent stops toolkit's DefaultCLH from opening toolkit.defaultChromeURI
    // (geckoview.xhtml) as a startup window with no nsIGeckoViewView argument.
    char* geckoArgv[] = {argv[0], (char*)"-silent", (char*)"-profile",
                         (char*)profile.fileSystemRepresentation, NULL};
    // No embedder loop: Gecko spins [NSApp run] itself, as in Firefox.
    return GeckoViewMacMain(4, geckoArgv, [HostRuntime new], NULL, NULL);
  }
}
