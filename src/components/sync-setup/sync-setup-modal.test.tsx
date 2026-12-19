/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { e2eeProvisioningSettledEvent } from '@/hooks/use-e2ee-ready'
import { dispatchMigrationRecoveryKey } from '@/hooks/use-migration-recovery-key'
import { postKeysSyncMessage } from '@/db/encryption'
import {
  clearAllKeys,
  generateAK,
  generateKeyPair,
  storeAK,
  storeDEK,
  generateMlKemKeyPair,
  storeKeyPair,
} from '@/crypto'
import { clearCachedSession, setCachedSession } from '@/lib/session-cache'
import { createSpyHttpClient } from '@/test-utils/http-client-spy'
import { waitForElement } from '@/test-utils/powersync-reactivity-test'
import { createTestProvider } from '@/test-utils/test-provider'
import { createMockHttpClient } from '@/test-utils/http-client'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import * as setupHook from '@/hooks/use-sync-setup'
import * as syncState from '@/db/powersync/sync-state'
import * as encryption from '@/services/encryption'
import { SyncSetupModal } from './sync-setup-modal'

const fireMigration = () => act(async () => dispatchMigrationRecoveryKey('word '.repeat(24).trim()))

describe('SyncSetupModal', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  afterEach(async () => {
    cleanup()
    await resetTestDatabase()
    await clearAllKeys()
    clearCachedSession()
    localStorage.removeItem('thunderbolt_device_id')
  })

  const renderModal = (open = true) => {
    const onOpenChange = mock(() => {})
    const onComplete = mock(() => {})
    const TestProvider = createTestProvider({ httpClient: createMockHttpClient(null) })
    render(<SyncSetupModal open={open} onOpenChange={onOpenChange} onComplete={onComplete} />, {
      wrapper: TestProvider,
    })
    return { onOpenChange, onComplete }
  }

  it('stops approval polling when the waiting modal closes', async () => {
    const wrapper = createTestProvider()
    const hook = renderHook(() => setupHook.useSyncSetup(), { wrapper })
    const setup = { ...hook.result.current, step: 'approval-waiting' as const, reset: () => {} }
    hook.unmount()
    const useSetup = spyOn(setupHook, 'useSyncSetup').mockReturnValue(setup)
    const check = spyOn(encryption, 'checkApprovalAndUnwrap').mockResolvedValue(false)
    try {
      const props = { onOpenChange: mock(), onComplete: mock() }
      const view = render(<SyncSetupModal {...props} open />, { wrapper })
      await act(async () => {
        await getClock().tickAsync(6000)
      })
      expect(check).toHaveBeenCalled()
      view.rerender(<SyncSetupModal {...props} open={false} />)
      const calls = check.mock.calls.length
      await act(async () => {
        await getClock().tickAsync(10000)
      })
      expect(check).toHaveBeenCalledTimes(calls)
      view.unmount()
    } finally {
      useSetup.mockRestore()
      check.mockRestore()
    }
  })

  it('stops approval polling on dismissal even when cancellation fails, and resets on reopen', async () => {
    await clearAllKeys()
    const ecdh = await generateKeyPair()
    const mlkem = generateMlKemKeyPair()
    await storeKeyPair(ecdh.privateKey, ecdh.publicKey, mlkem.publicKey, mlkem.secretKey)
    localStorage.setItem('thunderbolt_device_id', 'receiver')
    setCachedSession({ user: { id: 'account-1' } })
    const requests: string[] = []
    const { httpClient } = createSpyHttpClient(async (request) => {
      const path = new URL(request.url).pathname
      requests.push(path)
      if (path.endsWith('/devices')) {
        return Response.json({ trusted: false, pendingSince: '2026-11-06T12:00:00Z' })
      }
      if (path.endsWith('/envelope')) {
        return new Response(null, { status: 404 })
      }
      if (path.endsWith('/cancel-pending')) {
        return new Response(null, { status: 409 })
      }
      return Response.json({ scheme_version: 2, passkey_credential_id: null, key_version: 1 })
    })
    const onOpenChange = mock(() => {})
    const onComplete = mock(() => {})
    const view = render(<SyncSetupModal open onOpenChange={onOpenChange} onComplete={onComplete} />, {
      wrapper: createTestProvider({ httpClient }),
    })
    // Registration and checks include native crypto/IndexedDB work, so fake-time
    // progress alone cannot bound how long they take to finish under load.
    expect(await waitForElement(() => screen.queryByText('Approve this device'))).toBeVisible()
    const pollingStartedAt = performance.now()
    while (
      requests.filter((path) => path.endsWith('/envelope')).length <= 1 &&
      performance.now() - pollingStartedAt < 2000
    ) {
      await act(async () => {
        await getClock().tickAsync(1000)
      })
    }
    const pollsBeforeClose = requests.filter((path) => path.endsWith('/envelope')).length
    expect(pollsBeforeClose).toBeGreaterThan(1)

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close' })))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    view.rerender(<SyncSetupModal open={false} onOpenChange={onOpenChange} onComplete={onComplete} />)
    await act(async () => {
      await getClock().tickAsync(9000)
    })
    expect(requests.filter((path) => path.endsWith('/cancel-pending'))).toHaveLength(1)
    expect(requests.filter((path) => path.endsWith('/envelope'))).toHaveLength(pollsBeforeClose)
    expect(onComplete).not.toHaveBeenCalled()

    view.rerender(<SyncSetupModal open onOpenChange={onOpenChange} onComplete={onComplete} />)
    await act(async () => getClock().tickAsync(0))
    const reopened = await waitForElement(() => screen.queryByText('Approve this device'))
    expect(reopened).toBeVisible()
    await act(async () => {
      await getClock().tickAsync(3001)
    })
    expect(requests.filter((path) => path.endsWith('/envelope')).length).toBeGreaterThan(pollsBeforeClose)
  })

  it.each([true, false])('warns before a legacy recovery only when flagged (%p)', (legacyRecoveryPhrase) => {
    const wrapper = createTestProvider()
    const hook = renderHook(() => setupHook.useSyncSetup(), { wrapper })
    const setup = { ...hook.result.current, step: 'recovery-key-entry' as const, legacyRecoveryPhrase, reset: () => {} }
    hook.unmount()
    const useSetup = spyOn(setupHook, 'useSyncSetup').mockReturnValue(setup)
    try {
      render(<SyncSetupModal open onOpenChange={mock()} onComplete={mock()} />, { wrapper })
      const warning = screen.queryByText(
        "This recovery phrase was created before a security update, so Thunderbolt can't confirm that the encryption keys it unlocks are yours. Continue only if you have no approved device left.",
      )
      expect(warning !== null).toBe(legacyRecoveryPhrase)
    } finally {
      useSetup.mockRestore()
    }
  })

  describe('recovering with a v1 phrase', () => {
    let useSetup: ReturnType<typeof spyOn> | undefined
    afterEach(() => {
      useSetup?.mockRestore()
      useSetup = undefined
    })

    const renderWithSetup = (overrides: Partial<ReturnType<typeof setupHook.useSyncSetup>>) => {
      const wrapper = createTestProvider()
      const hook = renderHook(() => setupHook.useSyncSetup(), { wrapper })
      const setup = { ...hook.result.current, reset: () => {}, ...overrides }
      hook.unmount()
      useSetup = spyOn(setupHook, 'useSyncSetup').mockReturnValue(setup)
      render(<SyncSetupModal open onOpenChange={mock()} onComplete={mock()} />, { wrapper })
    }

    it('asks for the emailed code over the phrase step', async () => {
      const submitRecoveryStepUp = mock(async () => 'failed' as const)
      renderWithSetup({ step: 'recovery-step-up', stepUpOtp: '12345678', submitRecoveryStepUp })

      expect(screen.getByText('Enter your verification code')).toBeTruthy()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Generate new phrase' })))
      expect(submitRecoveryStepUp).toHaveBeenCalledTimes(1)
    })

    it('says the new phrase replaces the old one', () => {
      renderWithSetup({
        step: 'recovery-key-display',
        recoveryKey: Array(24).fill('word').join(' '),
        migratedRecoveryKey: true,
      })

      expect(screen.getByText('Save your new recovery phrase')).toBeTruthy()
    })
  })

  describe('yielding to keys stored by another tab', () => {
    const storeKeysFromAnotherTab = async () => {
      await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
      await storeDEK('0', 'd3JhcHBlZA==')
      postKeysSyncMessage({ type: 'invalidate' })
      for (let attempt = 0; attempt < 10; attempt++) {
        await act(async () => getClock().runAllAsync())
      }
    }

    it('completes an idle wizard', async () => {
      const { onComplete } = renderModal()
      await act(async () => getClock().runAllAsync())

      await storeKeysFromAnotherTab()

      expect(onComplete).toHaveBeenCalledTimes(1)
    })

    it('does not complete while the entry checks are still running', async () => {
      const onComplete = mock(() => {})
      const TestProvider = createTestProvider({ httpClient: createMockHttpClient(null) })
      render(<SyncSetupModal open checking onOpenChange={mock(() => {})} onComplete={onComplete} />, {
        wrapper: TestProvider,
      })

      await storeKeysFromAnotherTab()

      expect(onComplete).not.toHaveBeenCalled()
    })

    // First-device setup stores the keys and announces them to every tab, this one included, before
    // it shows the recovery phrase. Yielding then would close the wizard on the user's own enrollment.
    describe('on the intro step', () => {
      const renderIntro = (isLoading: boolean) => {
        const wrapper = createTestProvider({ httpClient: createMockHttpClient(null) })
        const hook = renderHook(() => setupHook.useSyncSetup(), { wrapper })
        const completeMigration = mock(async () => true)
        const setup = {
          ...hook.result.current,
          step: 'intro' as const,
          entryChecked: true,
          isLoading,
          completeMigration,
          reset: () => {},
        }
        hook.unmount()
        const useSetup = spyOn(setupHook, 'useSyncSetup').mockReturnValue(setup)
        const onComplete = mock(() => {})
        render(<SyncSetupModal open onOpenChange={mock()} onComplete={onComplete} />, { wrapper })
        return { completeMigration, restore: () => useSetup.mockRestore() }
      }

      it('does not yield while its own Continue is in flight', async () => {
        const { completeMigration, restore } = renderIntro(true)
        try {
          await act(async () => getClock().runAllAsync())

          await storeKeysFromAnotherTab()

          expect(completeMigration).not.toHaveBeenCalled()
        } finally {
          restore()
        }
      })

      it('yields once Continue is not in flight', async () => {
        const { completeMigration, restore } = renderIntro(false)
        try {
          await act(async () => getClock().runAllAsync())

          await storeKeysFromAnotherTab()

          expect(completeMigration).toHaveBeenCalledTimes(1)
        } finally {
          restore()
        }
      })
    })
  })

  describe('dismissing the wizard', () => {
    const dismissWith = async (error: string | null) => {
      const wrapper = createTestProvider({ httpClient: createMockHttpClient(null) })
      const hook = renderHook(() => setupHook.useSyncSetup(), { wrapper })
      const setup = { ...hook.result.current, step: 'intro' as const, entryChecked: true, error, reset: () => {} }
      hook.unmount()
      const useSetup = spyOn(setupHook, 'useSyncSetup').mockReturnValue(setup)
      const decline = spyOn(syncState, 'declineSyncSetup').mockResolvedValue()
      try {
        render(<SyncSetupModal open onOpenChange={mock()} onComplete={mock()} />, { wrapper })
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close' })))
        return decline.mock.calls.length
      } finally {
        useSetup.mockRestore()
        decline.mockRestore()
      }
    }

    it('declines sync when the user closes a wizard that was working', async () => {
      expect(await dismissWith(null)).toBe(1)
    })

    it('does not decline sync when the wizard is closed after an error', async () => {
      expect(await dismissWith('Could not reach the server')).toBe(0)
    })
  })

  describe('yielding to the seamless v1→v2 migration', () => {
    it('completes setup rather than just closing', async () => {
      // The migration provisioned this device's keys — the wizard's whole success
      // condition. Closing without completing drops the user's request to enable
      // sync, so the toggle they just flipped snaps back off.
      const { onOpenChange, onComplete } = renderModal()

      await fireMigration()

      expect(onComplete).toHaveBeenCalledTimes(1)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    it('ignores the migration while closed', async () => {
      const { onOpenChange, onComplete } = renderModal(false)

      await fireMigration()

      expect(onComplete).not.toHaveBeenCalled()
      expect(onOpenChange).not.toHaveBeenCalled()
    })

    it('asks every key-trust reader to re-read once setup completes', async () => {
      // Preferences stays mounted under the wizard; without this its guards
      // keep the trust they read before the keys changed.
      const settled = mock(() => {})
      window.addEventListener(e2eeProvisioningSettledEvent, settled)
      renderModal()

      await fireMigration()

      window.removeEventListener(e2eeProvisioningSettledEvent, settled)
      expect(settled).toHaveBeenCalledTimes(1)
    })

    it('asks key-trust readers to re-read when the wizard is dismissed', async () => {
      // A recovery can leave the unverified marker behind even when it fails.
      const settled = mock(() => {})
      window.addEventListener(e2eeProvisioningSettledEvent, settled)
      renderModal()
      await act(async () => getClock().runAllAsync())

      fireEvent.click(screen.getByRole('button', { name: 'Close' }))

      window.removeEventListener(e2eeProvisioningSettledEvent, settled)
      expect(settled).toHaveBeenCalledTimes(1)
    })

    it('completes only once when the migration event fires twice', async () => {
      const { onComplete } = renderModal()

      await fireMigration()
      await fireMigration()

      expect(onComplete).toHaveBeenCalledTimes(1)
    })
  })
})
