/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { clearAllKeys, generateAK, storeAK, storeDEK } from '@/crypto'
import { act, cleanup, renderHook } from '@testing-library/react'
import { getClock } from '@/testing-library'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as dbEncryption from '@/db/encryption'
import { dispatchE2eeProvisioningSettled, useDeviceKeyTrust, useE2eeReady, useKeysMissing } from './use-e2ee-ready'

/**
 * Drive the hook's async read to completion, then assert.
 *
 * Two harness facts make the obvious spellings wrong here. `waitFor` routes
 * through the `asyncWrapper` configured in `src/testing-library.ts` and lands
 * on testing-library's fake-timer path, which throws. And a bare
 * `await new Promise(r => setTimeout(r, 1))` never resolves, because that file
 * installs a GLOBAL fake clock — real timers do not fire until it is ticked.
 * So: tick the clock inside `act`, exactly as `waitForElement` does.
 */
const settle = async (reads: () => boolean): Promise<void> => {
  const clock = getClock()
  for (let attempt = 0; attempt < 20; attempt++) {
    await act(async () => {
      clock.tick(10)
      await clock.runAllAsync()
    })
    if (reads()) {
      return
    }
  }
  throw new Error('useE2eeReady never reached the expected value')
}

/** What the seamless migration writes: an AK plus the initial wrapped DEK. */
const provision = async () => {
  await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
  await storeDEK('0', 'd3JhcHBlZA==')
}

describe('useE2eeReady', () => {
  beforeEach(async () => {
    await clearAllKeys()
  })

  afterEach(cleanup)

  it('reports false while the device holds no keys', async () => {
    const { result } = renderHook(() => useE2eeReady())
    await settle(() => result.current === false)
    expect(result.current).toBe(false)
  })

  it('reports true once the key hierarchy is complete', async () => {
    await provision()
    const { result } = renderHook(() => useE2eeReady())
    await settle(() => result.current === true)
    expect(result.current).toBe(true)
  })

  it('re-reads when provisioning settles, instead of latching the mounted value', async () => {
    // THE regression. The seamless v1→v2 migration runs fire-and-forget from
    // init while the app is usable, so a settings page can mount before the
    // keys land. The old one-shot effect latched `false` forever: the
    // change-phrase section stayed hidden and `useLockoutPending` never
    // enabled its query, so a revoked device whose rotation failed was never
    // offered "Finish securing".
    const { result } = renderHook(() => useE2eeReady())
    await settle(() => result.current === false)

    await provision()
    act(() => dispatchE2eeProvisioningSettled())

    await settle(() => result.current === true)
    expect(result.current).toBe(true)
  })
})

it('ignores a pre-provisioning read that finishes after the post-provisioning read', async () => {
  const initial = Promise.withResolvers<boolean>()
  const fresh = Promise.withResolvers<boolean>()
  const queue = [initial, fresh]
  const readReady = () => queue.shift()!.promise
  const { result } = renderHook(() => useE2eeReady(readReady))
  act(() => dispatchE2eeProvisioningSettled())
  await act(async () => {
    fresh.resolve(true)
  })
  expect(result.current).toBe(true)
  await act(async () => {
    initial.resolve(false)
  })
  expect(result.current).toBe(true)
})

describe('useDeviceKeyTrust', () => {
  afterEach(cleanup)

  it('re-reads the key trust when provisioning settles', async () => {
    let trust = { ready: true, unverified: false }
    const read = async () => trust
    const { result } = renderHook(() => useDeviceKeyTrust(read))
    await settle(() => result.current.ready)

    trust = { ready: true, unverified: true }
    act(() => dispatchE2eeProvisioningSettled())
    await settle(() => result.current.unverified)
    expect(result.current).toEqual({ ready: true, unverified: true })
  })
})

describe('useKeysMissing', () => {
  beforeEach(async () => {
    await clearAllKeys()
  })

  afterEach(cleanup)

  it('starts false, so a keyed device never flashes a missing-keys state', () => {
    const { result } = renderHook(() => useKeysMissing())
    expect(result.current).toBe(false)
  })

  it('reads the key store once per mount, not once per render', async () => {
    const reads = spyOn(dbEncryption, 'hasAccountKey')
    try {
      const { result, rerender } = renderHook(() => useKeysMissing())
      await settle(() => result.current === true)
      const readsAfterMount = reads.mock.calls.length
      // Proves the spy intercepts the hook's read; otherwise both counts would be 0 and the test vacuous.
      expect(readsAfterMount).toBeGreaterThan(0)

      rerender()
      rerender()
      await act(async () => getClock().runAllAsync())

      expect(reads.mock.calls.length).toBe(readsAfterMount)
    } finally {
      reads.mockRestore()
    }
  })

  it('turns true for a keyless device and back to false once keys land', async () => {
    const { result } = renderHook(() => useKeysMissing())
    await settle(() => result.current === true)

    await provision()
    await act(async () => {
      dispatchE2eeProvisioningSettled()
    })
    await settle(() => result.current === false)
    expect(result.current).toBe(false)
  })

  it('stays false for a device that kept its AK but lost its wrapped DEKs, which still connects', async () => {
    await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
    const reads = spyOn(dbEncryption, 'hasAccountKey')
    try {
      const { result } = renderHook(() => useKeysMissing())
      await act(async () => getClock().runAllAsync())

      // The read finished and found the AK; without this the initial `false` would pass on its own.
      expect(reads).toHaveBeenCalled()
      expect(await reads.mock.results[0]?.value).toBe(true)
      expect(result.current).toBe(false)
    } finally {
      reads.mockRestore()
    }
  })

  it('reports missing when the key store cannot be read, as the connect refuses it', async () => {
    await provision()
    const reads = spyOn(dbEncryption, 'hasAccountKey').mockRejectedValue(new Error('storage blocked'))
    try {
      const { result } = renderHook(() => useKeysMissing())
      await settle(() => result.current === true)

      expect(reads).toHaveBeenCalled()
      expect(result.current).toBe(true)
    } finally {
      reads.mockRestore()
    }
  })

  describe('when the tab becomes visible again', () => {
    const setVisibility = (state: 'visible' | 'hidden') =>
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })

    afterEach(() => {
      // Drops the own property, so the document's real getter shows through again.
      Reflect.deleteProperty(document, 'visibilityState')
    })

    it('re-reads without any event, which bounds a lost keys-sync message', async () => {
      const { result } = renderHook(() => useKeysMissing())
      await settle(() => result.current === true)

      await provision()
      setVisibility('visible')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })

      await settle(() => result.current === false)
      expect(result.current).toBe(false)
    })

    it('does not re-read when the tab is hidden', async () => {
      const { result } = renderHook(() => useKeysMissing())
      await settle(() => result.current === true)

      await provision()
      setVisibility('hidden')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => getClock().runAllAsync())

      expect(result.current).toBe(true)
    })
  })

  it('re-reads when another tab stores the keys, with no event in this window', async () => {
    const { result } = renderHook(() => useKeysMissing())
    await settle(() => result.current === true)

    await provision()
    // What every key store ends with, from another tab: only the keys-sync channel carries it here.
    dbEncryption.postKeysSyncMessage({ type: 'invalidate' })

    await settle(() => result.current === false)
    expect(result.current).toBe(false)
  })
})
