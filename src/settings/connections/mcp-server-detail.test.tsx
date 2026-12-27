/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { I18nProvider } from '@lingui/react'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { ComponentProps } from 'react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { i18n } from '@/i18n'
import { McpServerDetail } from './mcp-server-detail'

const server = { id: 'org-1', name: 'Company docs', type: 'http' as const, url: 'https://docs.example/mcp', enabled: 1 }

const renderDetail = (overrides: Partial<ComponentProps<typeof McpServerDetail>> = {}) =>
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <McpServerDetail
          server={server}
          status="error"
          connectionError={null}
          actionError={null}
          oauthState={null}
          tools={[]}
          isRetrying={false}
          onRetry={mock(() => {})}
          onClose={mock(() => {})}
          {...overrides}
        />
      </TooltipProvider>
    </I18nProvider>,
  )

afterEach(cleanup)

describe('McpServerDetail', () => {
  it('offers Authorize on a 401, and the menu, when it can act on the server', () => {
    renderDetail({
      oauthState: { phase: 'needs-auth' },
      onAuthorize: mock(() => {}),
      onEdit: mock(() => {}),
      onDelete: mock(() => {}),
    })
    expect(screen.getByRole('button', { name: 'Authorize' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument()
  })

  it('shows a read-only server with no Authorize, no menu, Retry on its error, and its notice', () => {
    const onRetry = mock(() => {})
    renderDetail({
      oauthState: { phase: 'needs-auth' },
      connectionError: { reason: null },
      onRetry,
      notice: 'Managed by your organization',
    })
    expect(screen.queryByRole('button', { name: 'Authorize' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument()
    expect(screen.getByText('Managed by your organization')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
  it('names the reason for a failed connection in place of the generic line', () => {
    renderDetail({ connectionError: { reason: 'The server refused the connection.' } })
    expect(screen.getByText('The server refused the connection.')).toBeInTheDocument()
    expect(screen.queryByText(/Could not connect to this server/)).not.toBeInTheDocument()
  })

  it('falls back to the generic line when the failure has no reason', () => {
    renderDetail({ connectionError: { reason: null } })
    expect(
      screen.getByText('Could not connect to this server. Check the URL and that the server is reachable.'),
    ).toBeInTheDocument()
  })
})
