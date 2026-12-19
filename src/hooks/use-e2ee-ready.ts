/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'
import type { DeviceKeyTrust } from '@/components/recovery-continuity/recovery-continuity-status'
import { isAKUnverified } from '@/crypto'
import { createBroadcastKeysSyncChannel, hasAccountKey, needsSyncSetupWizard } from '@/db/encryption'

/**
 * Whether E2EE v2 is fully operational on this device: the local key hierarchy
 * is complete (AK + at least one wrapped DEK).
 * False for pre-encryption accounts and for devices that haven't yet migrated,
 * followed, or run the setup wizard.
 */
export const isE2eeReady = async (): Promise<boolean> => !(await needsSyncSetupWizard())

/**
 * Fired when app init has finished deciding this device's encryption state —
 * migrated, followed, already set up, or nothing to do. Init runs headlessly
 * and owns no render surface, so it announces the transition the same way the
 * post-migration phrase does (`useMigrationRecoveryKey`).
 */
export const e2eeProvisioningSettledEvent = 'e2ee_provisioning_settled'

/** Announce that provisioning settled, so mounted readiness probes re-read. */
export const dispatchE2eeProvisioningSettled = (): void => {
  window.dispatchEvent(new Event(e2eeProvisioningSettledEvent))
}

/**
 * React flavor of `isE2eeReady`.
 *
 * This used to resolve once on mount, on the reasoning that key material only
 * appears through a full app flow. That holds for the setup wizard, which owns
 * the screen — but NOT for the seamless v1→v2 migration, which runs
 * fire-and-forget from init (`runEncryptionInit`) while the app is already
 * usable. A settings page mounted in that window latched `false` forever:
 * `useLockoutPending` kept its query disabled, so a revoked device whose
 * rotation never landed was never offered "Finish securing", and the
 * change-phrase section stayed hidden — until the page happened to remount.
 *
 * So it re-checks whenever provisioning announces it settled, on top of the
 * read it already did on mount.
 *
 * Deliberately NOT `useQuery`, which the review that found this suggested: the
 * caching and error state it would add are unused (a cheap IndexedDB read, and
 * two consumers that both want a plain boolean), and react-query queries do not
 * settle under `renderHook` in this test harness — so that shape would ship
 * this regression's own fix with no test to hold it.
 */
export const useE2eeReady = (readReady: () => Promise<boolean> = isE2eeReady): boolean =>
  useProvisioningRead(readReady, false)

/**
 * Whether this device cannot sync: it holds no Account Key, or its key store cannot be read. This
 * is the connect's rule, not `isE2eeReady`'s, so a device that only lost its wrapped DEKs, and is
 * connected while the codec restores them, does not show sync as off. An unreadable store counts as
 * missing because the connect refuses it the same way; reading it as present would show sync on for
 * a device that is not syncing. A module-level function, so the default reader keeps one identity
 * across renders.
 */
const isKeysMissing = async (): Promise<boolean> => !(await hasAccountKey().catch(() => false))

/**
 * True once the Account Key is known to be missing, or cannot be read. Unlike `!useE2eeReady()`,
 * it starts false, so a device that does hold its keys never flashes a "keys missing" state while
 * the first IndexedDB read is in flight. Re-read like `useE2eeReady`.
 */
export const useKeysMissing = (readMissing: () => Promise<boolean> = isKeysMissing): boolean =>
  useProvisioningRead(readMissing, false)

/** This device's key trust: whether it holds usable keys, and whether they were adopted unverified. */
export const readDeviceKeyTrust = async (): Promise<DeviceKeyTrust> => ({
  ready: await isE2eeReady(),
  unverified: await isAKUnverified(),
})

const untrusted: DeviceKeyTrust = { ready: false, unverified: false }

/**
 * React flavor of `readDeviceKeyTrust`, re-read like `useE2eeReady`. The guards
 * in the encryption service re-read the marker at action time; this only drives
 * what the UI offers.
 */
export const useDeviceKeyTrust = (read: () => Promise<DeviceKeyTrust> = readDeviceKeyTrust): DeviceKeyTrust =>
  useProvisioningRead(read, untrusted)

/**
 * Read `read` on mount, whenever provisioning settles in this window, whenever another
 * tab or context changes the keyring (any keys-sync message but a codec's `key-request`),
 * and whenever the tab becomes visible again.
 * The settled event is window-local, so without the channel a tab that stayed keyless while
 * another tab stored the keys would keep showing sync off until a reload. The channel is not
 * delivered to a tab that was not listening, or where `BroadcastChannel` does not exist, so the
 * visibility read is what bounds a missed message to the next time the user looks at the tab.
 * `fallback` until the first read, and on failure.
 */
const useProvisioningRead = <T>(read: () => Promise<T>, fallback: T): T => {
  const [value, setValue] = useState(fallback)

  // Legitimate useEffect: an async read on mount plus DOM event and BroadcastChannel
  // subscriptions, all with cleanup.
  useEffect(() => {
    let generation = 0
    const check = async () => {
      const attempt = ++generation
      // A key store this device cannot read is not a ready one. Swallowing to
      // `false` rather than rejecting keeps an unavailable IndexedDB (blocked
      // storage, private browsing) from surfacing as an unhandled rejection in
      // whatever settings surface happens to mount this — the app already has a
      // dedicated screen for genuinely unusable storage.
      const next = await read().catch(() => fallback)
      if (attempt === generation) {
        setValue(next)
      }
    }
    const checkWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void check()
      }
    }
    void check()
    window.addEventListener(e2eeProvisioningSettledEvent, check)
    document.addEventListener('visibilitychange', checkWhenVisible)
    const keysSync = createBroadcastKeysSyncChannel()
    keysSync?.channel.onMessage((message) => {
      if (message.type !== 'key-request') {
        void check()
      }
    })
    return () => {
      generation += 1
      window.removeEventListener(e2eeProvisioningSettledEvent, check)
      document.removeEventListener('visibilitychange', checkWhenVisible)
      keysSync?.close()
    }
  }, [read, fallback])

  return value
}
