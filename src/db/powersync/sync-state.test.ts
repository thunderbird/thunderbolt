/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as cryptoModule from '@/crypto'
import { clearAllKeys, generateAK, generateDEK, storeAK, storeDEK, wrapDEK } from '@/crypto'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { declineSyncSetup, isSyncEnabled, setSyncEnabled, waitForSyncCatchUp } from './sync-state'

const originalSettings = useLocalSettingsStore.getState()
afterEach(() => useLocalSettingsStore.setState(originalSettings))

it('ignores a stale sync preference without a server', () => {
  useLocalSettingsStore.setState({ cloudUrl: '', syncEnabled: true })
  expect(isSyncEnabled()).toBe(false)
})

it('requires server selection before enabling sync', async () => {
  useLocalSettingsStore.setState({ cloudUrl: '', syncEnabled: false })
  await expect(setSyncEnabled(true)).rejects.toThrow('Select a Thunderbolt server')
  expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
})

describe('declineSyncSetup', () => {
  beforeEach(async () => {
    await clearAllKeys()
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
  })

  afterEach(() => clearAllKeys())

  it('turns the saved preference off when the device still holds no keyring', async () => {
    await declineSyncSetup()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
  })

  it('leaves the preference on once the device holds its keys', async () => {
    const ak = await generateAK()
    await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
    await storeDEK('0', await wrapDEK(await generateDEK(true), ak, '0'))
    await declineSyncSetup()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)
  })

  it('leaves the preference on when the device kept its AK but lost its wrapped DEKs', async () => {
    // It connects and restores the DEKs through the codec's key request, so it can still sync.
    await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
    await declineSyncSetup()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)
  })

  it('leaves the preference on, and says so, when the key store cannot be read', async () => {
    // With no AK stored, only the failed read keeps the preference on.
    const read = spyOn(cryptoModule, 'getAK').mockRejectedValue(new Error('storage blocked'))
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(declineSyncSetup()).resolves.toBeUndefined()
      expect(read).toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
      warn.mockRestore()
    }
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)
  })

  it('does nothing when sync is already off', async () => {
    useLocalSettingsStore.setState({ syncEnabled: false })
    await declineSyncSetup()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
  })
})

type Predicate = (status: { lastSyncedAt: Date | undefined }) => boolean

/** The status fields `waitForSyncCatchUp` reads, recording the predicate it waits on. */
const createPowerSync = (connected: boolean, downloading: boolean) => {
  const waits: Predicate[] = []
  return {
    waits,
    powerSync: {
      currentStatus: { connected, dataFlowStatus: { downloading, uploading: false } },
      waitForStatus: async (predicate: Predicate) => {
        waits.push(predicate)
      },
    },
  }
}

describe('waitForSyncCatchUp', () => {
  beforeEach(() => {
    useLocalSettingsStore.setState({ cloudUrl: 'https://cloud.example.com/v1', syncEnabled: true })
  })

  it('does not wait when the device is connected and nothing is downloading', () => {
    const { powerSync } = createPowerSync(true, false)
    expect(waitForSyncCatchUp(powerSync)).toBeNull()
  })

  it('does not wait when sync is off', () => {
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
    const { powerSync } = createPowerSync(false, false)
    expect(waitForSyncCatchUp(powerSync)).toBeNull()
  })

  it.each([
    ['mid-download', true, true],
    ['not connected yet', false, false],
  ])('waits for a sync that completes after the call when the device is %s', (_, connected, downloading) => {
    const { powerSync, waits } = createPowerSync(connected, downloading)

    expect(waitForSyncCatchUp(powerSync)).not.toBeNull()

    const [predicate] = waits
    expect(predicate({ lastSyncedAt: new Date(Date.now() - 1) })).toBe(false)
    expect(predicate({ lastSyncedAt: new Date(Date.now() + 1) })).toBe(true)
    expect(predicate({ lastSyncedAt: undefined })).toBe(false)
  })
})
