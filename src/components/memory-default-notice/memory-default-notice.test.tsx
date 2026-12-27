/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { SidebarProvider } from '@/components/ui/sidebar'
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
import { MemoryDefaultNoticeProvider } from './memory-default-notice-provider'

const Path = () => <span data-testid="path">{useLocation().pathname}</span>

const renderNotice = async () => {
  const TestProvider = createTestProvider()
  render(
    <MemoryRouter initialEntries={['/chats/new']}>
      <TestProvider>
        <SidebarProvider>
          <MemoryDefaultNoticeProvider>
            <MemoryDefaultNotice />
            <Path />
          </MemoryDefaultNoticeProvider>
        </SidebarProvider>
      </TestProvider>
    </MemoryRouter>,
  )
  await act(async () => {
    await getClock().runAllAsync()
  })
}

const banner = () => screen.queryByRole('region', { name: 'Memory notice' })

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
    expect(banner()).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Saved memories is now on. Thunderbolt can remember lasting preferences and facts you share. You can turn this off anytime in Settings → Memory.',
    )
  })

  it('closes and marks the notice seen from Dismiss', async () => {
    await renderNotice()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      await getClock().runAllAsync()
    })
    expect(banner()).toBeNull()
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
    expect(banner()).toBeNull()
    expect(await noticeSeen()).toBe(true)
  })

  it('renders nothing outside the provider, as on routes outside the authenticated app', () => {
    render(
      <MemoryRouter>
        <SidebarProvider>
          <MemoryDefaultNotice />
        </SidebarProvider>
      </MemoryRouter>,
    )
    expect(banner()).toBeNull()
  })
})
