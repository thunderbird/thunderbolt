/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { renderWithReactivity } from '@/test-utils/powersync-reactivity-test'
import { IntegrationDetail } from './integration-detail'
import type { Integration } from './types'

const google: Integration = {
  id: 'google',
  name: 'Google',
  provider: 'google',
  connectLabel: 'Connect Google',
  icon: null,
  isEnabled: true,
  isConnected: true,
  userEmail: 'user@example.com',
}

const renderDetail = (integration: Integration) =>
  renderWithReactivity(
    <IntegrationDetail
      integration={integration}
      tools={[]}
      isProcessingCallback={false}
      onGetPro={() => {}}
      onDisconnect={() => {}}
      onError={() => {}}
      onClose={() => {}}
    />,
    { route: '/settings/connections' },
  )

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
afterEach(cleanup)

describe('IntegrationDetail', () => {
  it('offers a reconnect when the connected account needs a new consent', () => {
    renderDetail({ ...google, needsReconnect: true })
    expect(screen.getByText('Reconnect Google so Thunderbolt can use all of its tools.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reconnect Google' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
  })

  it('shows no reconnect for a healthy connection', () => {
    renderDetail(google)
    expect(screen.queryByRole('button', { name: 'Reconnect Google' })).toBeNull()
  })

  it('names each Google product that failed to connect, with its error', () => {
    renderDetail({
      ...google,
      productErrors: [{ title: 'Google Calendar', message: 'HTTP 403: Calendar MCP API has not been enabled' }],
    })
    expect(screen.getByText('Google Calendar could not connect.')).toBeTruthy()
    expect(screen.getByText('HTTP 403: Calendar MCP API has not been enabled')).toBeTruthy()
  })

  it('hides product errors once the account is disconnected', () => {
    renderDetail({ ...google, isConnected: false, productErrors: [{ title: 'Gmail', message: 'HTTP 403' }] })
    expect(screen.queryByText('Gmail could not connect.')).toBeNull()
  })
})
