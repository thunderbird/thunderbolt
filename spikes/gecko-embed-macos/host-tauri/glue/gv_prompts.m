/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// GeckoView leaves dialogs to the embedder: GeckoViewPrompter sends
// "GeckoView:Prompt" with {prompt: {id, type, title, msg, ...}} and waits for
// the reply (GeckoViewPrompt.sys.mjs, PromptCollection.sys.mjs). A nil reply
// dismisses. Dialogs are sheets on the host window and <select> is a menu at
// the pointer, both shown from the run loop.

#import "gv_prompts.h"

#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#include "geckoview_glue.h"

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

static NSMutableDictionary<NSString*, NSString*>* gLabels;
typedef void (^GVReply)(id result);

// Open prompts by id, for GeckoView:Prompt:Dismiss: @[NSAlert, NSMenu or
// NSOpenPanel, GVReply].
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

// Prompts come from the helper, which is untrusted: every field is read through
// one of these, so a field of the wrong type reads as missing instead of
// throwing in the host.

static NSString* StringValue(id value) {
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static NSString* NonEmptyString(id value) {
  return StringValue(value).length ? value : nil;
}

static BOOL BoolValue(id value) {
  return [value isKindOfClass:NSNumber.class] && [value boolValue];
}

static NSArray* ArrayValue(id value) {
  return [value isKindOfClass:NSArray.class] ? value : @[];
}

static NSDictionary* DictionaryValue(id value) {
  return [value isKindOfClass:NSDictionary.class] ? value : @{};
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
  for (id entry in ArrayValue(items)) {
    NSDictionary* item = DictionaryValue(entry);
    if (BoolValue(item[@"separator"])) {
      [menu addItem:NSMenuItem.separatorItem];
      continue;
    }
    NSString* title = NonEmptyString(item[@"label"]) ?: @" ";
    id children = item[@"items"];
    if ([children isKindOfClass:NSArray.class]) {
      NSMenuItem* header = [[NSMenuItem alloc] initWithTitle:title action:nil keyEquivalent:@""];
      header.enabled = NO;
      header.indentationLevel = indent;
      [menu addItem:header];
      selected = AddChoices(menu, children, indent + 1, pick) ?: selected;
      continue;
    }
    NSString* choiceId = StringValue(item[@"id"]);
    if (!choiceId) {
      continue;
    }
    GVBlockMenuItem* option = [[GVBlockMenuItem alloc] initWithTitle:title
                                                             handler:^{
                                                               pick(choiceId);
                                                             }];
    option.enabled = !BoolValue(item[@"disabled"]);
    option.indentationLevel = indent;
    if (BoolValue(item[@"selected"])) {
      option.state = NSControlStateValueOn;
      selected = option;
    }
    [menu addItem:option];
  }
  return selected;
}

void gv_set_menu_labels(const char* open_in_new_tab, const char* copy_link) {
  gOpenInNewTabLabel = @(open_in_new_tab);
  gCopyLinkLabel = @(copy_link);
}

void GVShowLinkMenu(NSString* uri, void (^openInNewTab)(void)) {
  NSPoint where = NSEvent.mouseLocation;
  PerformOnRunLoop(^{
    NSMenu* menu = [[NSMenu alloc] initWithTitle:@""];
    [menu addItem:[[GVBlockMenuItem alloc] initWithTitle:gOpenInNewTabLabel handler:openInNewTab]];
    [menu addItem:[[GVBlockMenuItem alloc]
                      initWithTitle:gCopyLinkLabel
                            handler:^{
                              [NSPasteboard.generalPasteboard clearContents];
                              [NSPasteboard.generalPasteboard setString:uri
                                                                forType:NSPasteboardTypeString];
                            }]];
    [menu popUpMenuPositioningItem:nil atLocation:where inView:nil];
  });
}

void GVDismissPrompt(NSString* promptId) {
  NSArray* open = gOpenPrompts[promptId];
  id ui = open.firstObject;
  if ([ui isKindOfClass:NSAlert.class] || [ui isKindOfClass:NSWindow.class]) {
    NSWindow* sheet = [ui isKindOfClass:NSAlert.class] ? [ui window] : ui;
    [sheet.sheetParent endSheet:sheet returnCode:NSModalResponseAbort];
  } else if ([ui isKindOfClass:NSMenu.class]) {
    [ui cancelTracking];
  }
  if (open) {
    ((GVReply)open.lastObject)(nil);  // no-op if it already replied
  }
}

static void ShowAlert(NSDictionary* prompt, NSString* promptId, NSWindow* window, GVReply reply);
static void ShowChoiceMenu(NSDictionary* prompt, NSString* promptId, GVReply reply);
static void ShowFilePanel(NSDictionary* prompt, NSString* promptId, NSWindow* window, GVReply reply);
static void ShowPermission(NSDictionary* prompt, NSString* promptId, NSWindow* window, GVReply reply);
static NSArray<UTType*>* ContentTypes(NSArray* accept);
static NSString* OriginOf(id uri);

void GVShowPrompt(NSDictionary* prompt, NSWindow* window, void (^result)(id)) {
  // geckoview_glue.m checked that `id` and `type` are strings.
  NSString* promptId = prompt[@"id"];
  __block void (^pending)(id) = result;
  GVReply reply = ^(id answer) {
    if (!pending) {
      return;
    }
    pending(answer);
    pending = nil;
    [gOpenPrompts removeObjectForKey:promptId];
  };
  NSString* kind = prompt[@"type"];
  if ([kind isEqualToString:@"choice"]) {
    ShowChoiceMenu(prompt, promptId, reply);
  } else if ([kind isEqualToString:@"file"]) {
    ShowFilePanel(prompt, promptId, window, reply);
  } else if ([kind isEqualToString:@"permission"]) {
    ShowPermission(prompt, promptId, window, reply);
  } else {
    ShowAlert(prompt, promptId, window, reply);
  }
}

static void ShowAlert(NSDictionary* prompt, NSString* promptId, NSWindow* window, GVReply reply) {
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
    NSArray* titles = ArrayValue(prompt[@"btnTitle"]);
    NSArray* customTitles = ArrayValue(prompt[@"btnCustomTitle"]);
    NSDictionary* standard = @{
      @"ok" : ok,
      @"cancel" : cancel,
      @"yes" : Label(@"yes", @"Yes"),
      @"no" : Label(@"no", @"No"),
    };
    for (NSNumber* index in @[ @0, @1, @2 ]) {
      NSUInteger i = index.unsignedIntegerValue;
      NSString* name = i < titles.count ? NonEmptyString(titles[i]) : nil;
      NSString* buttonTitle = [name isEqualToString:@"custom"]
                                  ? (i < customTitles.count ? NonEmptyString(customTitles[i]) : nil)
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
    NSDictionary* options = DictionaryValue(prompt[@"options"]);
    BOOL passwordOnly = [StringValue(prompt[@"mode"]) isEqualToString:@"password"];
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
  BOOL hasCheck = BoolValue(prompt[@"hasCheck"]);
  if (hasCheck) {
    alert.showsSuppressionButton = YES;
    alert.suppressionButton.title = NonEmptyString(prompt[@"checkMsg"]) ?: @"";
    alert.suppressionButton.state =
        BoolValue(prompt[@"checkValue"]) ? NSControlStateValueOn : NSControlStateValueOff;
  }

  TrackPrompt(promptId, alert, reply);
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
static void ShowChoiceMenu(NSDictionary* prompt, NSString* promptId, GVReply reply) {
  if ([StringValue(prompt[@"mode"]) isEqualToString:@"multiple"]) {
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

// <input type=file>, as an open panel on the host window. Gecko only asks
// after a user click (FilePickerDelegate checks canOpenModalPicker) and the
// helper reads the chosen paths; the page gets File objects for exactly what
// the user picked, never a path it chose.
static void ShowFilePanel(NSDictionary* prompt, NSString* promptId, NSWindow* window,
                          GVReply reply) {
  NSString* mode = StringValue(prompt[@"mode"]);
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

/// "scheme://host[:port]" for a page URL, the part a permission belongs to;
/// nil for anything without a host, so the sheet never shows text of the
/// helper's choosing in its place.
static NSString* OriginOf(id uri) {
  NSString* string = StringValue(uri);
  NSURL* url = string ? [NSURL URLWithString:string] : nil;
  if (!url.scheme || !url.host.length) {
    return nil;
  }
  NSString* port = url.port ? [NSString stringWithFormat:@":%@", url.port] : @"";
  return [NSString stringWithFormat:@"%@://%@%@", url.scheme, url.host, port];
}

// A permission request the helper asks the user about (the "permission"
// prompt: {access: "camera", "microphone", "cameraAndMicrophone" or
// "location", uri}), as a sheet naming the site. "Don't Allow" is the default
// button, so Return never grants anything. Replies {allow: YES or NO}: a
// dictionary, as every reply crosses to the helper as JSON.
static void ShowPermission(NSDictionary* prompt, NSString* promptId, NSWindow* window,
                           GVReply reply) {
  NSDictionary* titles = @{
    @"cameraAndMicrophone" : Label(@"cameraAndMicrophoneTitle",
                                   @"Allow this site to use your camera and microphone?"),
    @"camera" : Label(@"cameraTitle", @"Allow this site to use your camera?"),
    @"microphone" : Label(@"microphoneTitle", @"Allow this site to use your microphone?"),
    @"location" : Label(@"locationTitle", @"Allow this site to see your location?"),
  };
  NSString* access = StringValue(prompt[@"access"]);
  NSString* title = access ? titles[access] : nil;
  NSString* origin = OriginOf(prompt[@"uri"]);
  if (!title || !origin) {
    reply(@{@"allow" : @NO});
    return;
  }
  NSAlert* alert = [NSAlert new];
  alert.messageText = title;
  alert.informativeText = origin;
  [alert addButtonWithTitle:Label(@"dontAllow", @"Don’t Allow")];
  [alert addButtonWithTitle:Label(@"allow", @"Allow")];

  TrackPrompt(promptId, alert, reply);
  PerformOnRunLoop(^{
    if (!gOpenPrompts[promptId]) {
      return;
    }
    [alert beginSheetModalForWindow:window
                  completionHandler:^(NSModalResponse response) {
                    reply(@{@"allow" : @(response == NSAlertSecondButtonReturn)});
                  }];
  });
}
