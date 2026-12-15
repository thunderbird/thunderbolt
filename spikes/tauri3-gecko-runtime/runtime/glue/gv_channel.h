/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The host ↔ Gecko helper connection: one socket, each message a property
// list dictionary prefixed with its length (4 bytes, big endian). Every
// message has an "op"; the ops are listed in geckoview_glue.m (host) and
// helper/gv_helper.m (helper).

#ifndef gv_channel_h
#define gv_channel_h

#import <Foundation/Foundation.h>

// The helper finds its end of the connection at this file descriptor.
static const int kGVChannelFD = 3;

// The largest message either side accepts. A longer one, or one that isn't a
// binary property list dictionary, closes the connection.
static const uint32_t kGVMaxMessageLength = 4 * 1024 * 1024;

// A message's "body", when it is data (a request or response body), can be
// larger: it travels ahead of the message in "part" messages of at most
// kGVMaxPartLength bytes, and the reader puts it back together. A body longer
// than kGVMaxBodyLength closes the connection.
static const NSUInteger kGVMaxPartLength = 1024 * 1024;
static const NSUInteger kGVMaxBodyLength = 256 * 1024 * 1024;

// The most either side holds in received messages not yet handled, or in
// messages not yet written; one message always fits when nothing else waits.
// The reader stops reading at the first limit; a sender that reaches the
// second closes the connection, since the other side stopped reading. A
// message larger than the limit is held apart from it while it is written,
// so the traffic sent meanwhile still has the whole limit to itself.
static const size_t kGVMaxQueuedBytes = 64 * 1024 * 1024;

// A cursor image's largest side, in pixels and in points.
static const NSInteger kGVMaxCursorPixels = 256;

@interface GVChannel : NSObject

// Messages and the close arrive on the main queue. `onClose` runs once,
// when the other side exits or closes its end.
- (instancetype)initWithFD:(int)fd
                 onMessage:(void (^)(NSDictionary* message))onMessage
                   onClose:(void (^)(void))onClose;

// Queued, so the caller never waits on the other process.
- (void)send:(NSDictionary*)message;

// Shuts the connection down; `onClose` follows once the reader stops.
- (void)close;

@end

#endif
