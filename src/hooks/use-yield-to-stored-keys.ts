/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useEffectEvent } from 'react'
import { announcesStoredKeys, createBroadcastKeysSyncChannel, needsSyncSetupWizard } from '@/db/encryption'

type UseYieldToStoredKeysOptions = {
  /** Whether the wizard is open on a step that has not started enrolling this device yet. */
  idle: boolean
  /** Called once the keyring is confirmed present. */
  onYield: () => void
}

/**
 * Complete an idle sync-setup wizard when another tab stores this device's keys.
 *
 * Every keyless tab opens the re-enrollment wizard at boot. When one of them is
 * approved, the others reconnect sync through the keys-sync channel, but their
 * wizards stayed up asking to set up a device that was already set up.
 *
 * Yielding means succeeding, as in `useYieldToMigration`: the keys are the
 * wizard's whole success condition. The announcement only prompts a re-read, so
 * a message that does not leave a complete keyring here changes nothing. Limited
 * to the idle step, so it never cuts across this tab's own enrollment, whose key
 * store announces itself to every other channel handle in this tab too.
 *
 * It also reads the keyring once when it becomes idle: an announcement that arrived while the
 * wizard was still checking the account (not idle) was ignored, and nothing announces it again.
 */
export const useYieldToStoredKeys = ({ idle, onYield }: UseYieldToStoredKeysOptions): void => {
  // `onYield` changes identity on every parent render, and the announcement that triggers
  // the yield also re-renders the parent. Depending on it would rebuild the channel mid-read
  // and drop the yield, so the subscription reads the latest callback instead.
  const yieldNow = useEffectEvent(onYield)

  // Legitimate useEffect: BroadcastChannel subscription with cleanup.
  useEffect(() => {
    if (!idle) {
      return
    }
    let active = true
    const yieldIfKeysStored = async () => {
      const missing = await needsSyncSetupWizard().catch(() => true)
      if (active && !missing) {
        yieldNow()
      }
    }
    const keysSync = createBroadcastKeysSyncChannel()
    keysSync?.channel.onMessage(async (message) => {
      if (announcesStoredKeys(message)) {
        await yieldIfKeysStored()
      }
    })
    void yieldIfKeysStored()
    return () => {
      active = false
      keysSync?.close()
    }
  }, [idle])
}
