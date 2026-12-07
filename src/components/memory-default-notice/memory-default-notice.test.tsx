/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { getSettings, updateSettings } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { reconcileDefaults } from '@/lib/reconcile-defaults'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { MemoryRouter, useLocation } from 'react-router'
import { MemoryDefaultNotice } from './memory-default-notice'

const Path = () => <span data-testid="path">{useLocation().pathname}</span>

const renderNotice = async () => {
  const TestProvider = createTestProvider()
  render(
    <MemoryRouter initialEntries={['/chats/new']}>
      <TestProvider>
        <MemoryDefaultNotice />
        <Path />
      </TestProvider>
    </MemoryRouter>,
  )
  await act(async () => {
    await getClock().runAllAsync()
  })
}

const noticeSeen = async () =>
  (await getSettings(getDb(), { memory_default_notice_seen: false })).memoryDefaultNoticeSeen

describe('MemoryDefaultNotice', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(cleanup)
  beforeEach(async () => {
    await resetTestDatabase()
    await reconcileDefaults(getDb())
    await updateSettings(getDb(), { user_has_completed_onboarding: true })
  })

  it('announces that Saved memories is on and where to turn it off', async () => {
    await renderNotice()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Saved memories is now on' +
        'Thunderbolt can remember lasting preferences and facts you share. You can turn this off anytime in Settings → Memory.',
    )
  })

  it.each(['Got it', 'Dismiss notification'])('closes and marks the notice seen from "%s"', async (name) => {
    await renderNotice()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name }))
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('status')).toHaveTextContent('')
    expect(screen.getByTestId('path')).toHaveTextContent('/chats/new')
    expect(await noticeSeen()).toBe(true)
  })

  it('opens Memory settings and marks the notice seen', async () => {
    await renderNotice()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Memory settings' }))
      await getClock().runAllAsync()
    })
    expect(screen.getByTestId('path')).toHaveTextContent('/settings/memory')
    expect(screen.getByRole('status')).toHaveTextContent('')
    expect(await noticeSeen()).toBe(true)
  })
})
