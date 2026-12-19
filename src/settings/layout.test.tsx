/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'

import { useConfigStore } from '@/api/config-store'
import { CreateItemProvider } from '@/components/create-item/context'
import { SidebarProvider } from '@/components/ui/sidebar'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createTestProvider } from '@/test-utils/test-provider'
import { SettingsIndex, SettingsLocationProvider, useSettingsLocations } from '@/layout/settings-modal'
import { restoreViewport, setViewport } from '@/test-utils/viewport'
import type { ReactNode } from 'react'
import SettingsLayout from './layout'

/** The router-root split the app performs, so the modal can find the page it sits over. */
const WithSettingsLocations = ({ children }: { children: ReactNode }) => (
  <SettingsLocationProvider value={useSettingsLocations()}>{children}</SettingsLocationProvider>
)

const LocationProbe = () => <output data-testid="location">{useLocation().pathname}</output>

const renderAt = (path: string) => {
  const TestProvider = createTestProvider()
  return render(
    <TestProvider>
      <SidebarProvider>
        <CreateItemProvider>
          <MemoryRouter initialEntries={[path]}>
            <WithSettingsLocations>
              <Routes>
                <Route path="/chats/new" element={<LocationProbe />} />
                <Route path="/settings" element={<SettingsLayout />}>
                  <Route index element={<SettingsIndex />} />
                  <Route path="models" element={<div>Models page</div>} />
                </Route>
              </Routes>
            </WithSettingsLocations>
          </MemoryRouter>
        </CreateItemProvider>
      </SidebarProvider>
    </TestProvider>,
  )
}

describe('SettingsLayout', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(() => {
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  afterEach(() => {
    cleanup()
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  it('renders the settings pages by default', () => {
    renderAt('/settings/models')

    expect(screen.getByText('Models page')).toBeInTheDocument()
  })

  it('wraps the settings page in the quick-create layout', () => {
    renderAt('/settings/models')

    const createItemLayout = document.querySelector('[data-slot="create-item-layout"]')
    expect(createItemLayout).toContainElement(screen.getByText('Models page'))
  })

  it('sends a deep link back to the chat home in minimal mode', () => {
    useConfigStore.setState({ config: { minimalMode: true } })
    renderAt('/settings/models')

    expect(screen.getByTestId('location')).toHaveTextContent('/chats/new')
    expect(screen.queryByText('Models page')).not.toBeInTheDocument()
  })

  describe('in a narrow desktop window', () => {
    beforeEach(() => setViewport(820))
    afterEach(restoreViewport)

    const sectionNav = () => screen.queryByRole('navigation', { name: 'Settings sections' })

    it('shows one section at a time, with a link back to the list', () => {
      renderAt('/settings/models')

      expect(screen.getByText('Models page')).toBeInTheDocument()
      expect(sectionNav()).toBeNull()
      expect(screen.getByRole('button', { name: 'All settings' })).toBeInTheDocument()
    })

    it('returns to the list with focus on the section it left', () => {
      renderAt('/settings/models')

      fireEvent.click(screen.getByRole('button', { name: 'All settings' }))

      expect(screen.queryByText('Models page')).not.toBeInTheDocument()
      const modelsRow = within(sectionNav()!).getByRole('button', { name: 'Models' })
      expect(modelsRow).toHaveFocus()
      expect(modelsRow).not.toHaveAttribute('aria-current')
    })

    it('keeps the sidebar beside the section in a wide window', () => {
      restoreViewport()
      renderAt('/settings/models')

      expect(sectionNav()).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'All settings' })).toBeNull()
    })
  })
})
