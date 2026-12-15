/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The event bus is an Objective-C port of the iOS Swift EventDispatcher
// (mobile/ios/GeckoTestBrowser/GeckoView/EventDispatcher.swift).

#import "gv_engine.h"

#import <dlfcn.h>
#import <mach-o/dyld.h>
#import <objc/runtime.h>

#import "GeckoView/GeckoViewMacBootstrap.h"
#import "GeckoView/GeckoViewSwiftSupport.h"

static __weak id<GVEngineDelegate> gDelegate;
static NSString* gProfileName;
// App mode (GVEngineInitApp): the profile's absolute path and the app's hosts.
static NSString* gAppProfilePath;
static NSArray<NSString*>* gAppHosts;

typedef void (^GVHandler)(NSString* type, NSDictionary* message,
                          id<EventCallback> callback);

// Some Gecko handlers answer unconditionally (GeckoViewPreferences calls
// aCallback.onSuccess), so every event the helper sends carries a callback.
// Replies are unused; errors are logged.
@interface GVLogCallback : NSObject <EventCallback>
@property(nonatomic, copy) NSString* type;
@end

@implementation GVLogCallback
- (void)sendSuccess:(id)response {
}
- (void)sendError:(id)response {
  NSLog(@"gecko-helper: %@ failed: %@", self.type, response);
}
@end

static GVLogCallback* LogCallback(NSString* type) {
  GVLogCallback* callback = [GVLogCallback new];
  callback.type = type;
  return callback;
}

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
  [_gecko dispatchToGecko:type message:message callback:LogCallback(type)];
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
    [_gecko dispatchToGecko:event[0] message:message callback:LogCallback(event[0])];
  }
}
@end

@interface GVRuntime : NSObject <SwiftGeckoViewRuntime>
@property(nonatomic, readonly) GVDispatcher* dispatcher;  // Gecko's runtime-wide bus
@end

@implementation GVRuntime {
  NSMutableDictionary<NSString*, GVDispatcher*>* _named;
}

- (instancetype)init {
  if ((self = [super init])) {
    _dispatcher = [GVDispatcher new];
    _named = [NSMutableDictionary dictionary];
  }
  return self;
}

- (id<SwiftEventDispatcher>)runtimeDispatcher {
  return _dispatcher;
}

- (id<SwiftEventDispatcher>)dispatcherByName:(const char*)name {
  NSString* key = @(name);
  if (!_named[key]) {
    _named[key] = [GVDispatcher new];
  }
  return _named[key];
}
@end

@interface GVEngineSession ()
@property(nonatomic, readwrite) NSInteger hostId;
@property(nonatomic, strong) GVDispatcher* dispatcher;
@property(nonatomic, strong) id<GeckoViewWindow> geckoWindow;
@property(nonatomic, weak) NSView* parent;
@property(nonatomic) NSRect frame;
@property(nonatomic) BOOL hasFrame;
// The id Gecko knows the session by, and names its window after.
@property(nonatomic, copy) NSString* geckoSessionId;
@property(nonatomic) BOOL inactive;  // set while the host hides the session
// From a failed load until the next load starts, and the URL that failed.
@property(nonatomic) BOOL showingErrorPage;
@property(nonatomic, copy) NSString* failedURI;
// Whether Gecko made the failed load a history entry. When the load had moved
// the tab to a new process it doesn't: the entry is still the page before.
@property(nonatomic) BOOL errorPageCommitted;
// Whether any page has committed, so there is one to go back to.
@property(nonatomic) BOOL hasCommittedPage;
// The page being loaded, from the request until it stops.
@property(nonatomic, copy) NSString* loadingURI;
- (void)applyFrame;
@end

// What a failed load shows in Gecko: nothing, under the host's own message.
static NSString* const kErrorPageURI = @"data:text/html;charset=utf-8,";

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

static NSString* NonEmptyString(id value) {
  return [value isKindOfClass:NSString.class] && [value length] ? value : nil;
}

// Prompts the host shows; GeckoView sends their replies' shapes in
// GeckoViewPrompt.sys.mjs and FilePickerDelegate.sys.mjs. Others (datetime,
// color, share...) aren't implemented, so they are dismissed.
static NSSet<NSString*>* HostPromptTypes(void) {
  static NSSet* types;
  types = types ?: [NSSet setWithArray:@[
    @"alert", @"button", @"text", @"auth", @"beforeUnload", @"repost", @"choice",
    @"file"
  ]];
  return types;
}

// MARK: - Gecko

// Gecko's entry points, resolved from XUL when the first session opens.
static __typeof__(&GeckoViewMacStart) pStart;
static __typeof__(&GeckoViewMacRequestQuit) pRequestQuit;
static __typeof__(&GeckoViewOpenWindow) pOpenWindow;
static __typeof__(&GeckoViewMacEmbedView) pEmbedView;
static __typeof__(&GeckoViewMacSetViewFrame) pSetViewFrame;

typedef enum { GVStopped, GVStarting, GVRunning } GVState;
static GVState gState = GVStopped;
static NSMutableArray<GVEngineSession*>* gPending;  // opened before Gecko was ready
static BOOL gQuitWhenReady;

static GVRuntime* gRuntime;

void GVEngineInit(id<GVEngineDelegate> delegate, NSString* profileName) {
  gDelegate = delegate;
  gProfileName = profileName;
}

void GVEngineInitApp(id<GVEngineDelegate> delegate, NSString* profilePath,
                     NSArray<NSString*>* hosts) {
  gDelegate = delegate;
  gAppProfilePath = profilePath;
  gAppHosts = hosts;
}

static BOOL IsAppMode(void) {
  return gAppProfilePath != nil;
}

static NSString* ExecutablePath(void) {
  char path[PATH_MAX];
  uint32_t size = sizeof path;
  return _NSGetExecutablePath(path, &size) == 0 ? @(path) : NSProcessInfo.processInfo.arguments[0];
}

// XUL sits next to the helper, in the app's Contents/MacOS.
static void LoadXUL(void) {
  NSString* dir = ExecutablePath().stringByResolvingSymlinksInPath.stringByDeletingLastPathComponent;
  NSString* path = [dir stringByAppendingPathComponent:@"XUL"];
  void* xul = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
  if (!xul) {
    NSLog(@"[helper] couldn't load Gecko: %s", dlerror());
    abort();
  }
  pStart = dlsym(xul, "GeckoViewMacStart");
  pRequestQuit = dlsym(xul, "GeckoViewMacRequestQuit");
  pOpenWindow = dlsym(xul, "GeckoViewOpenWindow");
  pEmbedView = dlsym(xul, "GeckoViewMacEmbedView");
  pSetViewFrame = dlsym(xul, "GeckoViewMacSetViewFrame");
  if (!pStart || !pRequestQuit || !pOpenWindow || !pEmbedView || !pSetViewFrame) {
    NSLog(@"[helper] XUL lacks the GeckoView for macOS entry points");
    abort();
  }
}

static void OpenInGecko(GVEngineSession* session);

static BOOL gAccessibilityWanted;

// Gecko builds its accessibility tree only once an assistive app shows up,
// which it learns from its own NSApp, and those apps talk to the host's. This
// forces it on for this run: the default branch isn't saved in the profile.
static void EnableAccessibility(void) {
  [gRuntime.dispatcher dispatch:@"GeckoView:Preferences:SetPref"
                        message:@{
                          @"prefs" : @[ @{
                            @"pref" : @"accessibility.force_disabled",
                            @"type" : @64,  // nsIPrefBranch.PREF_INT
                            @"value" : @-1,  // force enabled
                            @"branch" : @"default",
                          } ]
                        }];
}

void GVEngineEnableAccessibility(void) {
  if (gAccessibilityWanted) {
    return;
  }
  gAccessibilityWanted = YES;
  if (gState == GVRunning) {
    EnableAccessibility();
  }
}

static void OnGeckoReady(void* __unused context) {
  gState = GVRunning;
  if (gQuitWhenReady) {
    pRequestQuit();
    return;
  }
  if (IsAppMode()) {
    // Runtime events go out in order, so the hosts are set before any session
    // opened below can load from them.
    [gRuntime.dispatcher dispatch:@"GeckoView:Embedder:SetHosts"
                          message:@{@"hosts" : gAppHosts}];
  }
  // GeckoView for macOS asks about new windows only; this makes Gecko ask
  // about every top-level load too, as GeckoView:OnLoadRequest.
  if ([gDelegate respondsToSelector:@selector(session:loadRequest:reply:)]) {
    [gRuntime.dispatcher dispatch:@"GeckoView:Embedder:CheckNavigation"
                          message:@{@"enabled" : @YES}];
  }
  if (gAccessibilityWanted) {
    EnableAccessibility();
  }
  [gDelegate session:nil event:@"ready" value:@""];
  NSArray<GVEngineSession*>* pending = gPending;
  gPending = nil;
  for (GVEngineSession* session in pending) {
    OpenInGecko(session);
  }
}

// Gecko's own network traffic, switched off before it starts. An embedded
// runtime has no use for Firefox's update, telemetry, region and
// connectivity services. Safe Browsing is off too: its lists come from
// Google, and this build has no key for them.
//
// Remote settings stays on, for the CRLite filters: certificate revocation is
// checked on the device, so no CA learns which sites are opened. OCSP
// fetching is off for the same reason. Servers can still staple OCSP
// responses, and certificates from CAs outside Mozilla's root store (which
// CRLite doesn't cover) go without a revocation check, as in Firefox with
// OCSP off.
//
// The last two prefs turn on the backstop in GeckoViewEmbedderHosts: any
// other request Gecko makes for itself is refused (OCSP and the proxy
// auto-config file excepted), and logged. backgroundRequestHosts allows
// remote settings' server, its attachment CDN (which serves the filters) and
// the CDN of the certificate chains that sign its data.
//
// user.js is rewritten every start; its values also land in prefs.js, so a
// pref dropped from here keeps its last value in an existing profile.
static NSString* const kUserPrefs =
    @"user_pref(\"network.captive-portal-service.enabled\", false);\n"
    @"user_pref(\"network.connectivity-service.enabled\", false);\n"
    @"user_pref(\"captivedetect.canonicalURL\", \"\");\n"
    @"user_pref(\"browser.region.network.url\", \"\");\n"
    @"user_pref(\"browser.region.update.enabled\", false);\n"
    @"user_pref(\"toolkit.telemetry.enabled\", false);\n"
    @"user_pref(\"toolkit.telemetry.unified\", false);\n"
    @"user_pref(\"datareporting.healthreport.uploadEnabled\", false);\n"
    @"user_pref(\"datareporting.policy.dataSubmissionEnabled\", false);\n"
    @"user_pref(\"dom.push.connection.enabled\", false);\n"
    @"user_pref(\"extensions.update.enabled\", false);\n"
    @"user_pref(\"extensions.blocklist.enabled\", false);\n"
    @"user_pref(\"media.gmp-manager.updateEnabled\", false);\n"
    @"user_pref(\"browser.safebrowsing.malware.enabled\", false);\n"
    @"user_pref(\"browser.safebrowsing.phishing.enabled\", false);\n"
    @"user_pref(\"browser.safebrowsing.blockedURIs.enabled\", false);\n"
    @"user_pref(\"browser.safebrowsing.downloads.remote.enabled\", false);\n"
    @"user_pref(\"browser.safebrowsing.provider.google.updateURL\", \"\");\n"
    @"user_pref(\"browser.safebrowsing.provider.google4.updateURL\", \"\");\n"
    @"user_pref(\"browser.safebrowsing.provider.google5.updateURL\", \"\");\n"
    @"user_pref(\"security.pki.crlite_mode\", 2);\n"
    @"user_pref(\"security.remote_settings.crlite_filters.enabled\", true);\n"
    @"user_pref(\"security.remote_settings.intermediates.enabled\", true);\n"
    @"user_pref(\"security.OCSP.enabled\", 0);\n"
    @"user_pref(\"geckoview.embedder.refuseBackgroundRequests\", true);\n"
    @"user_pref(\"geckoview.embedder.backgroundRequestHosts\", "
    @"\"firefox.settings.services.mozilla.com,"
    @"firefox-settings-attachments.cdn.mozilla.net,"
    @"content-signature-2.cdn.mozilla.net\");\n";

// App mode only: the app's window draws its own backdrop (vibrancy) and the
// app's CSS expects to see it through transparent areas, as with WKWebView.
// Web pages keep Gecko's opaque default background.
static NSString* const kAppUserPrefs =
    @"user_pref(\"geckoview.embedder.transparent\", true);\n";

static void WriteUserPrefs(NSString* profile) {
  NSString* prefs =
      IsAppMode() ? [kUserPrefs stringByAppendingString:kAppUserPrefs] : kUserPrefs;
  NSError* error;
  if (![prefs writeToFile:[profile stringByAppendingPathComponent:@"user.js"]
                    atomically:YES
                      encoding:NSUTF8StringEncoding
                         error:&error]) {
    NSLog(@"gecko-helper: couldn't write user.js: %@", error);
  }
}

static void StartGecko(void) {
  gState = GVStarting;
  LoadXUL();

  // Web mode: a throwaway profile, kept out of the user's real Firefox
  // profiles. App mode: the app's own, which keeps its storage.
  NSString* profile =
      gAppProfilePath ?: [NSTemporaryDirectory() stringByAppendingPathComponent:gProfileName];
  [NSFileManager.defaultManager createDirectoryAtPath:profile
                          withIntermediateDirectories:YES
                                           attributes:nil
                                                error:nil];
  WriteUserPrefs(profile);

  // -silent: no DefaultCLH startup window (see the README's stage 2 notes).
  char* argv[] = {(char*)ExecutablePath().fileSystemRepresentation, (char*)"-silent",
                  (char*)"-profile", (char*)profile.fileSystemRepresentation, NULL};
  gRuntime = [GVRuntime new];
  pStart(4, argv, gRuntime, OnGeckoReady, NULL);
}

BOOL GVEngineQuitIfRunning(void) {
  switch (gState) {
    case GVStopped:
      return NO;
    case GVStarting:
      gQuitWhenReady = YES;  // Gecko can't run its quit until it's up
      return YES;
    case GVRunning:
      pRequestQuit();
      return YES;
  }
}

@implementation GVEngineSession

- (NSView*)geckoView {
  return self.parent ? self.geckoWindow.view : nil;
}

- (void)emit:(NSString*)type value:(NSString*)value {
  [gDelegate session:self event:type value:value ?: @""];
}

- (void)handle:(NSString*)type
       message:(NSDictionary*)message
      callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:Embedder:HostRequest"]) {
    if (![gDelegate respondsToSelector:@selector(session:hostRequest:reply:)]) {
      [callback sendError:@"unhandled"];
      return;
    }
    [gDelegate session:self
           hostRequest:message
                 reply:^(NSDictionary* response) {
                   if (response) {
                     [callback sendSuccess:response];
                   } else {
                     [callback sendError:@"failed"];
                   }
                 }];
    return;
  }
  if ([type isEqualToString:@"GeckoView:Embedder:Message"]) {
    if ([gDelegate respondsToSelector:@selector(session:message:url:)]) {
      [gDelegate session:self message:message[@"body"] url:message[@"url"]];
    }
    [callback sendSuccess:nil];
    return;
  }
  if ([type isEqualToString:@"GeckoView:Prompt"]) {
    [self showPrompt:message[@"prompt"] callback:callback];
    return;
  }
  if ([type isEqualToString:@"GeckoView:Prompt:Dismiss"]) {
    [gDelegate dismissPrompt:message[@"id"]];
    [callback sendSuccess:nil];
    return;
  }
  if ([self handlePermission:type message:message callback:callback]) {
    return;
  }
  if ([type isEqualToString:@"GeckoView:OnLoadRequest"]) {
    // The reply is "handled": YES stops the load.
    if ([self handleNewWindowRequest:message]) {
      [callback sendSuccess:@YES];
      return;
    }
    NSString* uri = NonEmptyString(message[@"uri"]);
    if (!uri || ![gDelegate respondsToSelector:@selector(session:loadRequest:reply:)]) {
      [callback sendSuccess:@NO];
      return;
    }
    // The host decides where its pages go (Tauri's navigation handler).
    [gDelegate session:self
           loadRequest:uri
                 reply:^(BOOL allow) {
                   [callback sendSuccess:@(!allow)];
                 }];
    return;
  }
  if ([type isEqualToString:@"GeckoView:OnLoadError"]) {
    self.showingErrorPage = YES;
    self.errorPageCommitted = NO;
    self.failedURI = NonEmptyString(message[@"uri"]);
    [self reportLoadError:message];
    [callback sendSuccess:kErrorPageURI];
    return;
  }
  if ([type isEqualToString:@"GeckoView:PageStop"]) {
    self.loadingURI = nil;
  }
  if ([type isEqualToString:@"GeckoView:LocationChange"]) {
    BOOL topLevel = [message[@"isTopLevel"] boolValue];
    BOOL canGoBack = [message[@"canGoBack"] boolValue];
    // A load that moves the tab to a new process starts there on an about:blank,
    // with no history: neither is where the tab is going.
    BOOL transientBlank = [message[@"uri"] isEqual:@"about:blank"] && self.loadingURI &&
                          ![self.loadingURI isEqual:@"about:blank"];
    if (topLevel && transientBlank && !self.showingErrorPage) {
      [callback sendSuccess:nil];
      return;
    }
    if (topLevel && self.showingErrorPage) {
      // A failed load that moved the tab to a new process leaves Gecko on an
      // about:blank instead of an error page with the failed URL. The host
      // keeps the failed URL, and Back returns to the page before (-goBack).
      self.errorPageCommitted = [message[@"uri"] isEqual:self.failedURI];
      canGoBack = canGoBack || (!self.errorPageCommitted && self.hasCommittedPage);
    } else if (topLevel) {
      self.hasCommittedPage = self.hasCommittedPage || ![message[@"uri"] isEqual:@"about:blank"];
      [self emit:@"location" value:message[@"uri"]];
    }
    [self emit:@"cangoback" value:canGoBack ? @"true" : @"false"];
    [self emit:@"cangoforward" value:[message[@"canGoForward"] boolValue] ? @"true" : @"false"];
  } else if ([type isEqualToString:@"GeckoView:PageStart"]) {
    // The error page's own load isn't a page the host should show as loading.
    if (![message[@"uri"] isEqual:kErrorPageURI]) {
      self.showingErrorPage = NO;
      self.failedURI = nil;
      self.loadingURI = NonEmptyString(message[@"uri"]);
      [self emit:@"pagestart" value:message[@"uri"]];
    }
  } else if (self.showingErrorPage &&
             ([type isEqualToString:@"GeckoView:ProgressChanged"] ||
              [type isEqualToString:@"GeckoView:PageStop"] ||
              [type isEqualToString:@"GeckoView:PageTitleChanged"])) {
    // Nothing to report: the host shows its own message over the error page.
  } else if ([type isEqualToString:@"GeckoView:ProgressChanged"]) {
    [self emit:@"progress" value:[message[@"progress"] stringValue]];
  } else if ([type isEqualToString:@"GeckoView:PageStop"]) {
    [self emit:@"pagestop" value:nil];
  } else if ([type isEqualToString:@"GeckoView:PageTitleChanged"]) {
    [self emit:@"title" value:message[@"title"]];
  } else if ([type isEqualToString:@"GeckoView:SecurityChanged"]) {
    BOOL secure = [message[@"identity"][@"secure"] boolValue];
    [self emit:@"security" value:secure ? @"secure" : @"insecure"];
  } else if ([type isEqualToString:@"GeckoView:ContextMenu"]) {
    // GeckoView leaves the context menu to the embedder.
    NSString* uri = NonEmptyString(message[@"uri"]);
    if (uri) {
      [gDelegate session:self linkMenu:uri];
    }
  } else if ([type isEqualToString:@"GeckoView:OpenInNewTab"]) {
    [self emit:@"newtab" value:message[@"uri"]];
  } else if ([type isEqualToString:@"GeckoView:ContentCrash"] ||
             [type isEqualToString:@"GeckoView:ContentKill"]) {
    [self emit:@"crash" value:nil];
  }
  [callback sendSuccess:nil];
}

// A top-level load failed (LoadURIDelegate). The host shows the message, in the
// app's language, so the reply is an empty page for Gecko to show under it. The
// host gets Gecko's raw codes and the failed URL, and decides what they mean.
- (void)reportLoadError:(NSDictionary*)message {
  NSNumber* error = [message[@"error"] isKindOfClass:NSNumber.class] ? message[@"error"] : @0;
  NSNumber* errorClass =
      [message[@"errorClass"] isKindOfClass:NSNumber.class] ? message[@"errorClass"] : @0;
  NSData* json = [NSJSONSerialization
      dataWithJSONObject:@{@"error" : error, @"errorClass" : errorClass, @"uri" : self.failedURI ?: @""}
                 options:0
                   error:nil];
  [self emit:@"loaderror" value:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]];
}

// window.open, target=_blank and other loads into a new window ask here first
// (LoadURIDelegate). The host's tabs are its own, so the URL opens in a new
// tab the way Command-click does, and "handled" makes the page's window.open
// return null. Same-window loads go ahead.
- (BOOL)handleNewWindowRequest:(NSDictionary*)message {
  // nsIBrowserDOMWindow: OPEN_NEWWINDOW 2, OPEN_NEWTAB 3,
  // OPEN_NEWTAB_BACKGROUND 5, OPEN_NEWTAB_FOREGROUND 6.
  NSInteger where = [message[@"where"] integerValue];
  if (where != 2 && where != 3 && where != 5 && where != 6) {
    return NO;
  }
  NSString* uri = NonEmptyString(message[@"uri"]);
  // A blank window the opener means to script has nothing to show in a tab.
  if (uri && ![uri isEqualToString:@"about:blank"]) {
    [self emit:@"newtab" value:uri];
  }
  return YES;
}

- (void)showPrompt:(NSDictionary*)prompt callback:(id<EventCallback>)callback {
  __block id<EventCallback> pending = callback;
  GVPromptReply reply = ^(id result) {
    [pending sendSuccess:result];  // once: later replies are no-ops
    pending = nil;
  };
  NSString* kind = prompt[@"type"];
  if ([kind isEqualToString:@"popup"] || [kind isEqualToString:@"redirect"]) {
    // Gecko only asks about popups its blocker stopped: ones the user didn't
    // start. Keep them blocked, as Firefox does until the user opts in.
    [self emit:@"popupblocked" value:prompt[@"targetUri"]];
    reply(@{@"response" : @NO});
  } else if ([HostPromptTypes() containsObject:kind]) {
    [gDelegate session:self prompt:prompt reply:reply];
  } else {
    reply(nil);
  }
}

// MARK: - Permissions
//
// Gecko asks the embedder before a page gets a device or a capability:
// GeckoView:ContentPermission (location, notifications, storage access, ...;
// reply nsIPermissionManager ALLOW_ACTION 1 or DENY_ACTION 2, which Gecko
// remembers for the site), GeckoView:MediaPermission (camera and microphone,
// asked on every getUserMedia; reply the chosen {video, audio} device ids or
// nil), and GeckoView:AndroidPermission (the app-level grant; on macOS the
// system asks the user itself, through TCC, on first use). Camera, microphone
// and location go to the host as a "permission" prompt naming the site;
// anything else is denied here without asking, so no capability reaches a page
// unless the user agreed to it in the host's window.

static const NSInteger kPermissionAllow = 1;
static const NSInteger kPermissionDeny = 2;

- (BOOL)handlePermission:(NSString*)type
                 message:(NSDictionary*)message
                callback:(id<EventCallback>)callback {
  if ([type isEqualToString:@"GeckoView:ContentPermission"]) {
    if (![message[@"perm"] isEqual:@"geolocation"]) {
      [callback sendSuccess:@(kPermissionDeny)];
      return YES;
    }
    [self askUser:@"location"
              uri:message[@"uri"]
            reply:^(BOOL allowed) {
              [callback sendSuccess:@(allowed ? kPermissionAllow : kPermissionDeny)];
            }];
    return YES;
  }
  if ([type isEqualToString:@"GeckoView:MediaPermission"]) {
    NSArray* video = [message[@"video"] isKindOfClass:NSArray.class] ? message[@"video"] : nil;
    NSArray* audio = [message[@"audio"] isKindOfClass:NSArray.class] ? message[@"audio"] : nil;
    if (!video.count && !audio.count) {
      [callback sendSuccess:nil];
      return YES;
    }
    NSString* access = video.count && audio.count ? @"cameraAndMicrophone"
                       : video.count              ? @"camera"
                                                  : @"microphone";
    [self askUser:access
              uri:message[@"uri"]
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

- (void)askUser:(NSString*)access uri:(id)uri reply:(void (^)(BOOL allowed))reply {
  NSDictionary* prompt = @{
    @"id" : [NSUUID UUID].UUIDString,
    @"type" : @"permission",
    @"access" : access,
    @"uri" : NonEmptyString(uri) ?: @"",
  };
  [gDelegate session:self
              prompt:prompt
               reply:^(id result) {
                 reply([result isKindOfClass:NSDictionary.class] && [result[@"allow"] boolValue]);
               }];
}

// MARK: - Commands

- (void)setFrame:(NSRect)frame {
  _frame = frame;
  _hasFrame = YES;
  [self applyFrame];
}

// Loads from the host get a null principal, as a link from outside the
// browser does (GeckoViewNavigation): with none, GeckoView would give them the
// system principal, which can open file:, chrome: and about: pages.
static const NSInteger kLoadFlagsExternal = 1 << 2;  // GeckoSession.LOAD_FLAGS_EXTERNAL

- (void)load:(NSString*)url {
  self.loadingURI = url;
  [self.dispatcher dispatch:@"GeckoView:LoadUri"
                    message:@{
                      @"uri" : url,
                      @"flags" : @(kLoadFlagsExternal),
                      @"headerFilter" : @1,  // HEADER_FILTER_CORS_SAFELISTED
                    }];
}

- (void)goBack {
  // Gecko's history is still on the page before an uncommitted failure.
  if (self.showingErrorPage && !self.errorPageCommitted) {
    [self.dispatcher dispatch:@"GeckoView:Reload" message:@{@"flags" : @0}];
    return;
  }
  [self.dispatcher dispatch:@"GeckoView:GoBack" message:@{@"userInteraction" : @YES}];
}

- (void)goForward {
  [self.dispatcher dispatch:@"GeckoView:GoForward" message:@{@"userInteraction" : @YES}];
}

// Reload on an uncommitted failed load tries that load again: Gecko's own
// reload would reload the page before it, the last one that committed.
- (void)reload {
  BOOL retry = self.showingErrorPage && !self.errorPageCommitted && self.failedURI;
  NSURL* failed = retry ? [NSURL URLWithString:self.failedURI] : nil;
  if ([failed.scheme isEqualToString:@"https"] || [failed.scheme isEqualToString:@"http"]) {
    [self load:self.failedURI];
    return;
  }
  [self.dispatcher dispatch:@"GeckoView:Reload" message:@{@"flags" : @0}];
}

- (void)stop {
  [self.dispatcher dispatch:@"GeckoView:Stop" message:@{}];
}

- (void)setScripts:(NSArray<NSDictionary*>*)scripts origins:(NSArray<NSString*>*)origins {
  [self.dispatcher dispatch:@"GeckoView:Embedder:SetScripts"
                    message:@{@"scripts" : scripts, @"origins" : origins}];
}

- (void)eval:(NSString*)script {
  [self.dispatcher dispatch:@"GeckoView:Embedder:Eval" message:@{@"script" : script}];
}

- (void)setActive:(BOOL)active {
  self.inactive = !active;
  // Before Gecko opens the session, OpenInGecko applies it.
  if (self.geckoWindow) {
    [self.dispatcher dispatch:@"GeckoView:SetActive" message:@{@"active" : @(active)}];
  }
}

+ (instancetype)openIn:(NSView*)parent
                hostId:(NSInteger)hostId
                   url:(NSString*)url
                opener:(GVEngineSession*)opener
            appScripts:(NSDictionary*)appScripts {
  GVEngineSession* session = [GVEngineSession new];
  session.hostId = hostId;
  session.parent = parent;
  session.geckoSessionId = [[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-"
                                                                               withString:@""];
  session.dispatcher = [GVDispatcher new];
  session.dispatcher.listenedTypes = [NSSet setWithArray:@[
    @"GeckoView:LocationChange", @"GeckoView:OnLoadRequest", @"GeckoView:OnLoadError",
    @"GeckoView:PageStart",
    @"GeckoView:PageStop", @"GeckoView:ProgressChanged", @"GeckoView:SecurityChanged",
    @"GeckoView:PageTitleChanged", @"GeckoView:ContentCrash", @"GeckoView:ContentKill",
    @"GeckoView:ContextMenu", @"GeckoView:OpenInNewTab", @"GeckoView:Prompt",
    @"GeckoView:Prompt:Dismiss", @"GeckoView:ContentPermission", @"GeckoView:MediaPermission",
    @"GeckoView:AndroidPermission", @"GeckoView:MediaRecordingStatusChanged",
    @"GeckoView:Embedder:Message", @"GeckoView:Embedder:HostRequest"
  ]];
  // Ahead of the first load, so its document already runs them.
  if (appScripts) {
    [session.dispatcher dispatch:@"GeckoView:Embedder:SetScripts" message:appScripts];
  }
  __weak GVEngineSession* weakSession = session;
  session.dispatcher.handler = ^(NSString* type, NSDictionary* message,
                                 id<EventCallback> callback) {
    [weakSession handle:type message:message callback:callback];
  };
  // Queued in the dispatcher until Gecko activates the session. A tab a page
  // asked for loads with its opener's principal; every other load is external
  // (see -load:), so Gecko's usual checks (no file:, about: or chrome: from
  // the web) always apply.
  NSMutableDictionary* load = [@{
    @"uri" : url,
    @"flags" : @(kLoadFlagsExternal),
    @"headerFilter" : @1,  // HEADER_FILTER_CORS_SAFELISTED
  } mutableCopy];
  if (opener) {
    load[@"referrerSessionId"] = opener.geckoSessionId;
    load[@"flags"] = @0;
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
  return session;
}

- (void)applyFrame {
  if (self.geckoWindow && self.hasFrame) {
    pSetViewFrame(self.geckoWindow, self.frame);
  }
}

- (void)close {
  [gPending removeObject:self];
  [self.geckoWindow close];
  self.geckoWindow = nil;
}
@end

static void OpenInGecko(GVEngineSession* session) {
  if (!session.parent) {
    return;
  }
  // Web mode is private, like Thunderbolt's current in-app browser: nothing
  // persists. The app keeps its storage.
  session.geckoWindow =
      pOpenWindow(session.geckoSessionId, session.dispatcher, SessionInitData(), !IsAppMode());
  pEmbedView(session.geckoWindow, session.parent);
  [session applyFrame];
  [session.dispatcher dispatch:@"GeckoView:SetActive" message:@{@"active" : @(!session.inactive)}];
  [gDelegate sessionDidEmbed:session];
}
