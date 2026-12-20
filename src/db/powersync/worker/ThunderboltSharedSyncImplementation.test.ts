/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { SqliteBucketStorage } from '@powersync/shared-internals'
import { ThunderboltSharedSyncImplementation } from './ThunderboltSharedSyncImplementation'

/** Exposes the protected hook and the params it reads, and a stand-in client port. */
class Probe extends ThunderboltSharedSyncImplementation {
  streamingImplementation() {
    this.syncParams = { streamOptions: { identifier: 'test' } } as typeof this.syncParams
    this.ports = [{ clientCapabilities: {} }] as unknown as typeof this.ports
    return this.generateStreamingImplementation()
  }
}

/** Hold the worker's lifetime lock without running its callback. */
const withNavigatorLocks = <T>(run: () => T): T => {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(navigator, 'locks', { value: { request: () => new Promise(() => {}) }, configurable: true })
  try {
    return run()
  } finally {
    if (previous) {
      Object.defineProperty(navigator, 'locks', previous)
    } else {
      delete (navigator as { locks?: unknown }).locks
    }
  }
}

describe('ThunderboltSharedSyncImplementation', () => {
  it('wraps control() on the bucket storage the sync stream reads', () => {
    const { adapter } = withNavigatorLocks(() => new Probe().streamingImplementation().webOptions)

    expect(adapter).toBeInstanceOf(SqliteBucketStorage)
    expect(adapter.control).not.toBe(SqliteBucketStorage.prototype.control)
  })
})
