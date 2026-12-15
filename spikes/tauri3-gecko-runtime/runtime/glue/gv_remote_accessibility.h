/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// AppKit's private bridge between two processes' accessibility trees, which
// WebKit uses between its UI and web processes (NSAccessibilitySPI.h). The
// helper makes a token for Gecko's view; the host turns it into an element it
// lists as its view's child, and assistive apps reach the helper's elements
// through it.

#ifndef gv_remote_accessibility_h
#define gv_remote_accessibility_h

#import <AppKit/AppKit.h>

@interface NSAccessibilityRemoteUIElement : NSObject
// The helper side: a token for `element`, for the host.
+ (NSData*)remoteTokenForLocalUIElement:(id)element;
// The helper side: the process its elements are shown in.
+ (void)registerRemoteUIProcessIdentifier:(pid_t)pid;
// The host side: the helper's element behind `token`.
- (instancetype)initWithRemoteToken:(NSData*)token;
@property(retain) id windowUIElement;
@property(retain) id topLevelUIElement;
@end

#endif
