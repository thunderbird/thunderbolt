/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigStore } from '@/api/config-store'
import { getSettings, updateSettings } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDatabaseInstance, getDb } from '@/db/database'
import type { DatabaseInterface } from '@/db/database-interface'
import { useSettings } from '@/hooks/use-settings'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { useMemoryDefaultNoticeState } from './use-memory-default-notice-state'

const flush = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

const renderState = () => {
  const TestProvider = createTestProvider()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={['/chats/new']}>
      <TestProvider>{children}</TestProvider>
    </MemoryRouter>
  )
  return renderHook(
    () => ({
      notice: useMemoryDefaultNoticeState(),
      path: useLocation().pathname,
      // Writes through the shared query cache, as a sign-in's write reaches it through the settings watcher.
      onboarding: useSettings({ user_has_completed_onboarding: false }).userHasCompletedOnboarding,
    }),
    { wrapper },
  )
}

const noticeSeen = async () =>
  (await getSettings(getDb(), { memory_default_notice_seen: false })).memoryDefaultNoticeSeen

describe('useMemoryDefaultNoticeState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  // Every case starts as an account the version 11 defaults have reached, so Saved memories is on unless it says otherwise.
  beforeEach(async () => {
    await resetTestDatabase()
    await reconcileDefaults(getDb())
  })

  it('shows an existing user the notice once settings load, and never again after dismissing it', async () => {
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
    const first = renderState()
    expect(first.result.current.notice.isOpen).toBe(false)
    await flush()
    expect(first.result.current.notice.isOpen).toBe(true)

    await act(async () => {
      await first.result.current.notice.dismiss()
    })
    expect(first.result.current.notice.isOpen).toBe(false)
    expect(await noticeSeen()).toBe(true)
    first.unmount()

    const second = renderState()
    await flush()
    expect(second.result.current.notice.isOpen).toBe(false)
  })

  it('opens Memory settings and marks the notice seen', async () => {
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
    const { result } = renderState()
    await flush()

    await act(async () => {
      await result.current.notice.openSettings()
    })
    expect(result.current.path).toBe('/settings/memory')
    expect(result.current.notice.isOpen).toBe(false)
    expect(await noticeSeen()).toBe(true)
  })

  it.each([
    ['a user still in onboarding', { user_has_completed_onboarding: false }],
    [
      'a new user whose onboarding memory step marked it seen',
      { user_has_completed_onboarding: true, memory_enabled: true, memory_default_notice_seen: true },
    ],
    ['a user who turned Saved memories off', { user_has_completed_onboarding: true, memory_enabled: false }],
    [
      'a 0.1.177 user whose onboarding memory step stored both switches',
      { user_has_completed_onboarding: true, memory_enabled: true, session_history_enabled: false },
    ],
  ])('stays hidden for %s', async (_, settings) => {
    await updateSettings(getDb(), settings)
    const { result } = renderState()
    await flush()
    expect(result.current.notice.isOpen).toBe(false)
  })

  it('waits for the first sync on a device with sync on, since the seen flag may come from another device', async () => {
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
    // The test database has no PowerSync, so attach a stand-in whose status the test controls.
    const database = getDatabaseInstance() as DatabaseInterface & { powerSyncInstance?: unknown }
    const listeners = new Set<(status: { hasSynced: boolean }) => void>()
    database.powerSyncInstance = {
      currentStatus: { hasSynced: false },
      registerListener: ({ statusChanged }: { statusChanged: (status: { hasSynced: boolean }) => void }) => {
        listeners.add(statusChanged)
        return () => listeners.delete(statusChanged)
      },
    }
    useLocalSettingsStore.setState({ syncEnabled: true })
    try {
      const { result } = renderState()
      await flush()
      expect(result.current.notice.isOpen).toBe(false)

      act(() => listeners.forEach((listener) => listener({ hasSynced: true })))
      expect(result.current.notice.isOpen).toBe(true)
    } finally {
      useLocalSettingsStore.setState({ syncEnabled: false })
      delete database.powerSyncInstance
    }
  })

  it('waits for the next launch when a sign-in marks onboarding done mid-session', async () => {
    const { result } = renderState()
    await flush()

    await act(async () => {
      await result.current.onboarding.setValue(true)
    })
    await flush()
    expect(result.current.onboarding.value).toBe(true)
    expect(result.current.notice.isOpen).toBe(false)
  })

  it('stays hidden in minimal mode, which has no Settings to open', async () => {
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
    useConfigStore.setState({ config: { minimalMode: true } })
    try {
      const { result } = renderState()
      await flush()
      expect(result.current.notice.isOpen).toBe(false)
    } finally {
      useConfigStore.setState({ config: {} })
    }
  })

  it('stays hidden in builds that skip onboarding', async () => {
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
    process.env.VITE_SKIP_ONBOARDING = 'true'
    try {
      const { result } = renderState()
      await flush()
      expect(result.current.notice.isOpen).toBe(false)
    } finally {
      delete process.env.VITE_SKIP_ONBOARDING
    }
  })
})
