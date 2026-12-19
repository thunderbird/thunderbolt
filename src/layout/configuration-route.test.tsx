/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'

import { useConfigStore } from '@/api/config-store'
import { ConfigurationRoute } from './configuration-route'

const LocationProbe = () => <output data-testid="location">{useLocation().pathname}</output>

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/chats/new" element={<LocationProbe />} />
        <Route element={<ConfigurationRoute />}>
          <Route path="agents" element={<div>Agents page</div>} />
          <Route path="skills" element={<div>Skills page</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )

describe('ConfigurationRoute', () => {
  afterEach(() => {
    cleanup()
    useConfigStore.setState({ config: {}, configLoaded: false })
  })

  it('renders the page when minimal mode is off', () => {
    useConfigStore.setState({ config: { minimalMode: false }, configLoaded: true })
    renderAt('/agents')

    expect(screen.getByText('Agents page')).toBeInTheDocument()
  })

  it.each(['/agents', '/skills'])('sends a minimal-mode deep link to %s back to the chat home', (path) => {
    useConfigStore.setState({ config: { minimalMode: true }, configLoaded: true })
    renderAt(path)

    expect(screen.getByTestId('location')).toHaveTextContent('/chats/new')
  })
})
