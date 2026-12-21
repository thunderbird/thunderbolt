/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * SDK-free access to the PowerSync singleton and sync preferences.
 *
 * This module is imported statically from entry-bundle code (app.tsx, hooks,
 * contexts), so it must never import `@powersync/web`/`@powersync/common` at
 * runtime — only as types. The actual SDK loads via the dynamic
 * `import('./powersync')` in `src/db/database.ts`; this module reaches the
 * instance through the database registry in `../database`.
 */

import { hasAccountKey } from '@/db/encryption'
import { getLocalSetting, useLocalSettingsStore } from '@/stores/local-settings-store'
import { withTimeout } from '@/lib/timeout'
import type { PowerSyncDatabase, SyncStatus } from '@powersync/web'
import { getDatabaseInstance } from '../database'

/** Custom event name for sync enabled changes */
export const syncEnabledChangeEvent = 'powersync_sync_enabled_change'

/**
 * Get PowerSync instance from singleton if available.
 * Returns null if not using PowerSync or not initialized.
 */
export const getPowerSyncInstance = (): PowerSyncDatabase | null => {
  try {
    const database = getDatabaseInstance()
    // PowerSyncDatabaseImpl exposes powerSyncInstance as a typed getter, but getDatabaseInstance()
    // returns the DatabaseInterface union which doesn't include PowerSync-specific properties.
    if ('powerSyncInstance' in database) {
      return (database as { powerSyncInstance: PowerSyncDatabase | null }).powerSyncInstance
    }
  } catch {
    // Not initialized or not PowerSync
  }
  return null
}

/**
 * Force a disconnect + reconnect cycle via the singleton database.
 * Guarded against concurrent attempts — no-ops if a reconnect is already in-flight.
 */
export const reconnectSync = async (): Promise<void> => {
  try {
    const database = getDatabaseInstance()
    if ('reconnect' in database) {
      await (database as { reconnect: () => Promise<void> }).reconnect()
    }
  } catch (error) {
    console.warn('Failed to reconnect PowerSync:', error)
  }
}

/**
 * Connects sync if the user has it enabled; a no-op when it is off, already connected,
 * or this device still holds no keyring (the connect itself refuses to open the stream
 * then). Call it once keys may have just landed, e.g. after the init-time v1→v2 migration,
 * since a keyless device skips the connect at boot and nothing else would retry it.
 */
export const resumeSync = async (): Promise<void> => {
  try {
    const database = getDatabaseInstance()
    if ('connectToSync' in database) {
      await (database as { connectToSync: () => Promise<void> }).connectToSync()
    }
  } catch (error) {
    console.warn('Failed to resume PowerSync:', error)
  }
}

/**
 * Check if sync is enabled by user preference
 */
export const isSyncEnabled = (): boolean => !!getLocalSetting('cloudUrl') && getLocalSetting('syncEnabled')

/** The part of PowerSync that {@link waitForSyncCatchUp} reads. */
type SyncStatusSource = {
  currentStatus: Pick<SyncStatus, 'connected' | 'dataFlowStatus'>
  waitForStatus: (predicate: (status: Pick<SyncStatus, 'lastSyncedAt'>) => boolean) => Promise<void>
}

/**
 * Resolves once a full sync lands, when this device may still be behind the server
 * (offline, connecting, or mid-download). Null when it is current or sync is off.
 *
 * App start waits only for priority 1, so `chat_threads` can be on screen before
 * their `chat_messages` arrive.
 */
export const waitForSyncCatchUp = (
  powerSync: SyncStatusSource | null = getPowerSyncInstance(),
): Promise<void> | null => {
  if (!powerSync || !isSyncEnabled()) {
    return null
  }
  const { connected, dataFlowStatus } = powerSync.currentStatus
  if (connected && !dataFlowStatus.downloading) {
    return null
  }
  const since = Date.now()
  return powerSync.waitForStatus((status) => (status.lastSyncedAt?.getTime() ?? 0) >= since)
}

/**
 * Set sync enabled preference, connect/disconnect from PowerSync, and dispatch change event
 */
export const setSyncEnabled = async (enabled: boolean): Promise<void> => {
  if (enabled && !getLocalSetting('cloudUrl')) {
    throw new Error('Select a Thunderbolt server before enabling sync')
  }
  // Update store and dispatch event
  useLocalSettingsStore.getState().setLocalSetting('syncEnabled', enabled)
  window.dispatchEvent(new CustomEvent(syncEnabledChangeEvent, { detail: enabled }))

  // Connect or disconnect from PowerSync Cloud
  try {
    const database = getDatabaseInstance()
    if ('connectToSync' in database && 'disconnectFromSync' in database) {
      if (enabled) {
        await (database as { connectToSync: () => Promise<void> }).connectToSync()
      } else {
        await withTimeout(
          (database as { disconnectFromSync: () => Promise<void> }).disconnectFromSync(),
          10_000,
          'disconnectFromSync',
        )
      }
    }
  } catch (error) {
    console.error('Failed to connect/disconnect from PowerSync:', error)
  }
}

/**
 * Called when the sync setup wizard is dismissed without finishing. A device that holds no Account
 * Key cannot sync, so declining recovery turns the saved preference off; otherwise the switches
 * could only ever offer to turn it on, and the re-enrollment prompt would reopen on every launch.
 * A device that still has its AK is left alone even without its wrapped DEKs, because it connects
 * and restores them itself. A no-op when sync is already off or the device can sync, and when the
 * key store cannot be read: that proves nothing about the keyring, and the connect already refuses
 * a device whose keys it cannot read, so the saved preference is not worth discarding for it.
 */
export const declineSyncSetup = async (): Promise<void> => {
  if (!isSyncEnabled()) {
    return
  }
  const canSync = await hasAccountKey().catch((error) => {
    console.warn('[sync] Could not read the key store while declining setup:', error)
    return true
  })
  if (!canSync) {
    await setSyncEnabled(false)
  }
}
