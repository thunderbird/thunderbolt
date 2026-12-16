/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { act, cleanup, renderHook } from '@testing-library/react'
import { clearAllKeys, generateAK, storeAK, storeDEK } from '@/crypto'
import { postKeysSyncMessage } from '@/db/encryption'
import { getClock } from '@/testing-library'
import { useYieldToStoredKeys } from './use-yield-to-stored-keys'

/** Let channel delivery and the IndexedDB read finish under the harness's global fake clock. */
const flush = async (): Promise<void> => {
  const clock = getClock()
  for (let attempt = 0; attempt < 10; attempt++) {
    await act(async () => {
      clock.tick(10)
      await clock.runAllAsync()
    })
  }
}

/** What an approval writes: an AK plus its wrapped DEK. */
const provision = async () => {
  await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
  await storeDEK('0', 'd3JhcHBlZA==')
}

describe('useYieldToStoredKeys', () => {
  beforeEach(async () => {
    await clearAllKeys()
  })

  afterEach(cleanup)

  it('yields once another tab stores this device keys', async () => {
    const onYield = mock(() => {})
    renderHook(() => useYieldToStoredKeys({ idle: true, onYield }))

    await provision()
    postKeysSyncMessage({ type: 'invalidate' })
    await flush()

    expect(onYield).toHaveBeenCalledTimes(1)
  })

  it('yields on becoming idle when the keys were stored while it was not', async () => {
    const onYield = mock(() => {})
    const { rerender } = renderHook(({ idle }) => useYieldToStoredKeys({ idle, onYield }), {
      initialProps: { idle: false },
    })

    // The announcement lands while the wizard is still checking the account, so nothing hears it.
    await provision()
    postKeysSyncMessage({ type: 'invalidate' })
    await flush()
    expect(onYield).not.toHaveBeenCalled()

    rerender({ idle: true })
    await flush()

    expect(onYield).toHaveBeenCalledTimes(1)
  })

  it('does not yield on becoming idle while the device is still keyless', async () => {
    const onYield = mock(() => {})
    renderHook(() => useYieldToStoredKeys({ idle: true, onYield }))
    await flush()

    expect(onYield).not.toHaveBeenCalled()
  })

  it('still yields when the parent re-renders with a new callback mid-announcement', async () => {
    const firstOnYield = mock(() => {})
    const latestOnYield = mock(() => {})
    const { rerender } = renderHook(({ onYield }) => useYieldToStoredKeys({ idle: true, onYield }), {
      initialProps: { onYield: firstOnYield },
    })

    await provision()
    postKeysSyncMessage({ type: 'invalidate' })
    rerender({ onYield: latestOnYield })
    await flush()

    expect(firstOnYield).not.toHaveBeenCalled()
    expect(latestOnYield).toHaveBeenCalledTimes(1)
  })

  it('ignores an announcement that leaves the device keyless', async () => {
    const onYield = mock(() => {})
    renderHook(() => useYieldToStoredKeys({ idle: true, onYield }))

    postKeysSyncMessage({ type: 'invalidate' })
    await flush()

    expect(onYield).not.toHaveBeenCalled()
  })

  it('does not cut across an enrollment already under way', async () => {
    const onYield = mock(() => {})
    renderHook(() => useYieldToStoredKeys({ idle: false, onYield }))

    await provision()
    postKeysSyncMessage({ type: 'invalidate' })
    await flush()

    expect(onYield).not.toHaveBeenCalled()
  })

  it('ignores a codec key request', async () => {
    const onYield = mock(() => {})
    renderHook(() => useYieldToStoredKeys({ idle: true, onYield }))

    await provision()
    postKeysSyncMessage({ type: 'key-request', keyId: '1', reason: 'unknown-key' })
    await flush()

    expect(onYield).not.toHaveBeenCalled()
  })
})
