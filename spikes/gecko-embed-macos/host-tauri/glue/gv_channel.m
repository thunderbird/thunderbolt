/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#import "gv_channel.h"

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
  // A blocking reader on its own thread: messages are small, and the thread
  // ends with the connection.
  [NSThread detachNewThreadWithBlock:^{
    while (YES) {
      uint32_t length;
      if (!ReadAll(fd, &length, sizeof length)) {
        break;
      }
      length = ntohl(length);
      if (length > kGVMaxMessageLength) {
        break;
      }
      NSMutableData* data = [NSMutableData dataWithLength:length];
      if (!ReadAll(fd, data.mutableBytes, data.length)) {
        break;
      }
      NSPropertyListFormat format;
      NSDictionary* message = [NSPropertyListSerialization propertyListWithData:data
                                                                        options:0
                                                                         format:&format
                                                                          error:nil];
      if (format != NSPropertyListBinaryFormat_v1_0 ||
          ![message isKindOfClass:NSDictionary.class]) {
        break;
      }
      dispatch_async(dispatch_get_main_queue(), ^{
        onMessage(message);
      });
    }
    shutdown(fd, SHUT_RDWR);
    dispatch_async(dispatch_get_main_queue(), onClose);
  }];
  return self;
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
  int fd = _fd;
  dispatch_async(_writeQueue, ^{
    uint32_t length = htonl((uint32_t)data.length);
    if (WriteAll(fd, &length, sizeof length)) {
      WriteAll(fd, data.bytes, data.length);
    }
  });
}

- (void)close {
  int fd = _fd;
  dispatch_async(_writeQueue, ^{
    // Wakes the reader, which then reports the close.
    shutdown(fd, SHUT_RDWR);
  });
}

@end
