/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { toSaveError } from './download'
import { writeFully } from './opfs-stage.worker'

// Importing the worker installs its message handler on this test window; later tests must not hear it.
afterAll(() => {
  self.onmessage = null
})

/** A handle over a fixed buffer that writes at most `limit` bytes per call. */
const fakeHandle = (size: number, limit = Infinity) => {
  const buffer = new Uint8Array(size)
  const calls: number[] = []
  const write = (bytes: Uint8Array, { at }: { at: number }) => {
    const count = Math.min(bytes.byteLength, limit)
    buffer.set(bytes.subarray(0, count), at)
    calls.push(count)
    return count
  }
  return { buffer, calls, write }
}

describe('writeFully', () => {
  it('writes a chunk in one call when the handle takes it all', () => {
    const handle = fakeHandle(8)
    expect(writeFully(handle, new Uint8Array([1, 2, 3]), 2)).toBe(5)
    expect(handle.calls).toEqual([3])
    expect([...handle.buffer]).toEqual([0, 0, 1, 2, 3, 0, 0, 0])
  })

  it('retries short writes until every byte is written in order', () => {
    const handle = fakeHandle(10, 2)
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7])
    expect(writeFully(handle, bytes, 3)).toBe(10)
    expect(handle.calls).toEqual([2, 2, 2, 1])
    expect([...handle.buffer]).toEqual([0, 0, 0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('throws a no-space error when a write makes no progress', () => {
    const handle = fakeHandle(4, 0)
    const error = (() => {
      try {
        writeFully(handle, new Uint8Array([1]), 0)
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('QuotaExceededError')
    expect(toSaveError(error).code).toBe('no_space')
  })
})
