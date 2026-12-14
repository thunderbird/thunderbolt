/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#import "gv_channel.h"

#include <stdatomic.h>
#include <sys/socket.h>
#include <unistd.h>

// Marks a message whose body came ahead of it in "part" messages.
static NSString* const kBodyInParts = @"bodyInParts";

static BOOL ReadAll(int fd, void* buffer, size_t length) {
  uint8_t* bytes = buffer;
  while (length) {
    ssize_t got = read(fd, bytes, length);
    if (got <= 0) {
      if (got < 0 && errno == EINTR) {
        continue;
      }
      return NO;
    }
    bytes += got;
    length -= (size_t)got;
  }
  return YES;
}

static BOOL WriteAll(int fd, const void* buffer, size_t length) {
  const uint8_t* bytes = buffer;
  while (length) {
    ssize_t sent = write(fd, bytes, length);
    if (sent < 0) {
      if (errno == EINTR) {
        continue;
      }
      return NO;
    }
    bytes += sent;
    length -= (size_t)sent;
  }
  return YES;
}

@implementation GVChannel {
  int _fd;
  dispatch_queue_t _writeQueue;
  // Set on _writeQueue, under @synchronized(self), when the socket is closed,
  // so neither a queued write nor -close reaches a reused descriptor number.
  BOOL _closed;
  // Bytes received but not yet handled on the main queue; the reader waits
  // while there are too many, so a busy main thread slows the sender down.
  NSCondition* _inboundCondition;
  size_t _inboundBytes;
  // Bytes queued for writing, and the part of them that belongs to messages
  // larger than kGVMaxQueuedBytes. Too many of the rest means the other side
  // stopped reading.
  atomic_size_t _outboundBytes;
  atomic_size_t _oversizedBytes;
}

- (instancetype)initWithFD:(int)fd
                 onMessage:(void (^)(NSDictionary*))onMessage
                   onClose:(void (^)(void))onClose {
  if (!(self = [super init])) {
    return nil;
  }
  _fd = fd;
  // A write after the other side died fails instead of killing us.
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
  _writeQueue = dispatch_queue_create("gv.channel.write", DISPATCH_QUEUE_SERIAL);
  _inboundCondition = [NSCondition new];
  // A blocking reader on its own thread: messages are small, and the thread
  // ends with the connection.
  [NSThread detachNewThreadWithBlock:^{
    [self readMessages:onMessage];
    shutdown(fd, SHUT_RDWR);
    // Writes still queued fail on the shut-down socket; then it closes.
    dispatch_async(self->_writeQueue, ^{
      @synchronized(self) {
        self->_closed = YES;
        close(fd);
      }
    });
    dispatch_async(dispatch_get_main_queue(), onClose);
  }];
  return self;
}

- (void)readMessages:(void (^)(NSDictionary*))onMessage {
  NSMutableData* body;  // the parts of the next message's body so far
  while (YES) {
    uint32_t length;
    if (!ReadAll(_fd, &length, sizeof length)) {
      return;
    }
    length = ntohl(length);
    if (length > kGVMaxMessageLength) {
      return;
    }
    NSMutableData* data = [NSMutableData dataWithLength:length];
    if (!ReadAll(_fd, data.mutableBytes, data.length)) {
      return;
    }
    NSPropertyListFormat format;
    NSDictionary* message = [NSPropertyListSerialization propertyListWithData:data
                                                                      options:0
                                                                       format:&format
                                                                        error:nil];
    if (format != NSPropertyListBinaryFormat_v1_0 ||
        ![message isKindOfClass:NSDictionary.class]) {
      return;
    }
    id op = message[@"op"];
    if ([op isEqual:@"part"]) {
      NSData* part = message[@"data"];
      if (![part isKindOfClass:NSData.class] || part.length > kGVMaxPartLength ||
          body.length + part.length > kGVMaxBodyLength) {
        return;
      }
      body = body ?: [NSMutableData data];
      [body appendData:part];
      continue;
    }
    if (body) {
      // Parts belong to the message right after them, which says so.
      if (![message[kBodyInParts] isEqual:@YES] || message[@"body"]) {
        return;
      }
      NSMutableDictionary* whole = [message mutableCopy];
      [whole removeObjectForKey:kBodyInParts];
      whole[@"body"] = body;
      message = whole;
      length += (uint32_t)body.length;  // at most kGVMaxBodyLength
      body = nil;
    } else if (message[kBodyInParts]) {
      return;
    }
    [_inboundCondition lock];
    while (_inboundBytes && _inboundBytes + length > kGVMaxQueuedBytes) {
      [_inboundCondition wait];
    }
    _inboundBytes += length;
    [_inboundCondition unlock];
    dispatch_async(dispatch_get_main_queue(), ^{
      onMessage(message);
      [self->_inboundCondition lock];
      self->_inboundBytes -= length;
      [self->_inboundCondition signal];
      [self->_inboundCondition unlock];
    });
  }
}

static NSData* Serialize(NSDictionary* message) {
  return [NSPropertyListSerialization dataWithPropertyList:message
                                                    format:NSPropertyListBinaryFormat_v1_0
                                                   options:0
                                                     error:nil];
}

/// `message` as framed property lists: a large data body first goes ahead in
/// parts (see kGVMaxPartLength), or nil if it can't be sent.
static NSArray<NSData*>* Frames(NSDictionary* message) {
  NSData* body = message[@"body"];
  NSMutableArray<NSData*>* frames = [NSMutableArray array];
  if ([body isKindOfClass:NSData.class] && body.length > kGVMaxPartLength) {
    if (body.length > kGVMaxBodyLength) {
      return nil;
    }
    for (NSUInteger offset = 0; offset < body.length; offset += kGVMaxPartLength) {
      NSRange range = NSMakeRange(offset, MIN(kGVMaxPartLength, body.length - offset));
      [frames addObject:Serialize(@{@"op" : @"part", @"data" : [body subdataWithRange:range]})];
    }
    NSMutableDictionary* rest = [message mutableCopy];
    [rest removeObjectForKey:@"body"];
    rest[kBodyInParts] = @YES;
    message = rest;
  }
  NSData* data = Serialize(message);
  if (!data || data.length > kGVMaxMessageLength) {
    return nil;
  }
  [frames addObject:data];
  return frames;
}

- (void)send:(NSDictionary*)message {
  NSArray<NSData*>* frames = Frames(message);
  if (!frames) {
    NSLog(@"[gv] can't send %@", message[@"op"]);
    return;
  }
  size_t size = 0;
  for (NSData* frame in frames) {
    size += sizeof(uint32_t) + frame.length;
  }
  BOOL oversized = size > kGVMaxQueuedBytes;
  if (![self admit:size oversized:oversized]) {
    NSLog(@"[gv] the other side stopped reading; closing the connection");
    [self close];
    return;
  }
  // One block, so a body's parts are never split by another message.
  dispatch_async(_writeQueue, ^{
    size_t unwritten = size;
    for (NSData* frame in frames) {
      if (self->_closed) {
        break;
      }
      uint32_t length = htonl((uint32_t)frame.length);
      if (!WriteAll(self->_fd, &length, sizeof length) ||
          !WriteAll(self->_fd, frame.bytes, frame.length)) {
        break;
      }
      // Released part by part, so a long body stops counting as it goes out.
      size_t written = sizeof length + frame.length;
      [self didWrite:written oversized:oversized];
      unwritten -= written;
    }
    [self didWrite:unwritten oversized:oversized];
  });
}

// Counts `size` bytes as queued, unless the other side has stopped reading:
// the ordinary messages already waiting leave no room for it, or (for a
// message larger than the limit) another such message is still being written.
- (BOOL)admit:(size_t)size oversized:(BOOL)oversized {
  @synchronized(self) {
    // In the order -didWrite: lowers them, so `ordinary` can't underflow.
    size_t total = atomic_load(&_outboundBytes);
    size_t big = atomic_load(&_oversizedBytes);
    size_t ordinary = total - big;
    BOOL stalled = oversized ? big > 0 || ordinary > kGVMaxQueuedBytes
                             : ordinary && ordinary + size > kGVMaxQueuedBytes;
    if (stalled) {
      return NO;
    }
    atomic_fetch_add(&_outboundBytes, size);
    if (oversized) {
      atomic_fetch_add(&_oversizedBytes, size);
    }
    return YES;
  }
}

// Stops counting `size` bytes once written, or dropped by a closed connection.
- (void)didWrite:(size_t)size oversized:(BOOL)oversized {
  if (oversized) {
    atomic_fetch_sub(&_oversizedBytes, size);
  }
  atomic_fetch_sub(&_outboundBytes, size);
}

- (void)close {
  // Not on the write queue: shutting down also unblocks a write stuck on a
  // full socket. It wakes the reader too, which then reports the close.
  @synchronized(self) {
    if (!_closed) {
      shutdown(_fd, SHUT_RDWR);
    }
  }
}

@end
