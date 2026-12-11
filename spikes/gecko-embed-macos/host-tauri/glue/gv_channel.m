/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#import "gv_channel.h"

#include <stdatomic.h>
#include <sys/socket.h>
#include <unistd.h>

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
  // Bytes queued for writing; too many means the other side stopped reading.
  atomic_size_t _outboundBytes;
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

- (void)send:(NSDictionary*)message {
  NSData* data = [NSPropertyListSerialization dataWithPropertyList:message
                                                            format:NSPropertyListBinaryFormat_v1_0
                                                           options:0
                                                             error:nil];
  if (!data) {
    NSLog(@"[gv] can't send %@", message[@"op"]);
    return;
  }
  size_t size = sizeof(uint32_t) + data.length;
  if (atomic_fetch_add(&_outboundBytes, size) + size > kGVMaxQueuedBytes) {
    NSLog(@"[gv] the other side stopped reading; closing the connection");
    atomic_fetch_sub(&_outboundBytes, size);
    [self close];
    return;
  }
  dispatch_async(_writeQueue, ^{
    if (!self->_closed) {
      uint32_t length = htonl((uint32_t)data.length);
      if (WriteAll(self->_fd, &length, sizeof length)) {
        WriteAll(self->_fd, data.bytes, data.length);
      }
    }
    atomic_fetch_sub(&self->_outboundBytes, size);
  });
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
