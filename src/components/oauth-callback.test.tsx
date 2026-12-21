/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { getClock } from '@/testing-library'
import { setOAuthState } from '@/lib/oauth-state'
import { setMcpOAuthState } from '@/lib/mcp-auth/mcp-oauth-state'
import '@testing-library/jest-dom'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import OAuthCallback from './oauth-callback'

type OAuthNavState = { connectionOAuthReturn?: string; oauth?: { error?: string | null } }

// Renders the navigation payload's error so tests can assert both the route
// taken and the error the destination page receives.
const PageProbe = ({ testId }: { testId: string }) => {
  const location = useLocation()
  const oauth = (location.state as OAuthNavState | null)?.oauth
  return (
    <div
      data-testid={testId}
      data-return={location.state?.connectionOAuthReturn}
      data-path={`${location.pathname}${location.search}${location.hash}`}
    >
      {oauth?.error}
    </div>
  )
}

// Both the MCP and integrations flows land on the combined Connections page —
// which handler processes the payload there is decided by `isMcpOAuthCallback`.
const renderCallback = () =>
  render(
    <MemoryRouter initialEntries={['/oauth/callback']}>
      <Routes>
        <Route path="/chats/new" element={<PageProbe testId="chat-page" />} />
        <Route path="/oauth/callback" element={<OAuthCallback />} />
        <Route path="/settings/connections" element={<PageProbe testId="connections-page" />} />
        <Route path="/settings/memory" element={<PageProbe testId="memory-page" />} />
      </Routes>
    </MemoryRouter>,
  )

// The component reads the callback params from window.location.search, not the
// (memory) router location — stub it per test (same pattern as
// post-update-redirect.test.ts) and restore in afterEach.
const originalLocation = window.location
const replace = mock((_url: string) => {})
const setCallbackUrl = (query: string) => {
  Object.defineProperty(window, 'location', {
    value: { ...originalLocation, search: query, replace },
    writable: true,
    configurable: true,
  })
}

// Settles the component's 500ms deferred redirect plus the async routing it runs.
const settleDeferredRedirect = async () => {
  await act(async () => {
    getClock().tick(500)
    await getClock().runAllAsync()
  })
}

describe('OAuthCallback routing', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.removeItem('thunderbolt-provider-authorization-draft')
  })

  afterEach(() => {
    sessionStorage.removeItem('thunderbolt-provider-authorization-draft')
    Object.defineProperty(window, 'location', { value: originalLocation, writable: true, configurable: true })
  })

  it('restores memory-provider callbacks to the Memory page with its connection aside', async () => {
    setMcpOAuthState({
      serverId: 'memory-provider',
      stateNonce: 'matching',
      returnTo: '/settings/memory',
      startedAt: Date.now(),
    })
    setCallbackUrl('?code=test-code&state=matching')
    renderCallback()
    await settleDeferredRedirect()
    expect(screen.getByTestId('memory-page')).toHaveAttribute('data-return', 'matching')
    expect(screen.getByTestId('memory-page')).toHaveAttribute('data-path', '/settings/memory')
    expect(screen.queryByTestId('connections-page')).toBeNull()
  })

  it('returns search authorization to onboarding without opening a connection aside', async () => {
    sessionStorage.setItem(
      'thunderbolt-provider-authorization-draft',
      JSON.stringify({ purpose: 'onboarding-search', provider: 'exa' }),
    )
    setMcpOAuthState({ serverId: 'oauth:exa', stateNonce: 'matching', returnTo: '/chats/new', startedAt: Date.now() })
    setCallbackUrl('?code=test-code&state=matching')
    renderCallback()
    await settleDeferredRedirect()
    expect(screen.getByTestId('chat-page')).not.toHaveAttribute('data-return')
    expect(screen.getByTestId('chat-page')).toHaveAttribute('data-path', '/chats/new')
    expect(screen.queryByTestId('connections-page')).toBeNull()
  })

  it.each(['custom-mcp-server', 'oauth:tavily'])(
    'ignores an old onboarding draft when returning from a different MCP connection (%s)',
    async (serverId) => {
      sessionStorage.setItem(
        'thunderbolt-provider-authorization-draft',
        JSON.stringify({ purpose: 'onboarding-search', provider: 'exa' }),
      )
      setMcpOAuthState({ serverId, stateNonce: 'matching', returnTo: '/chats/new', startedAt: Date.now() })
      setCallbackUrl('?code=test-code&state=matching')
      renderCallback()
      await settleDeferredRedirect()
      expect(screen.getByTestId('chat-page')).toHaveAttribute('data-return', 'matching')
    },
  )

  it.each(['mcp', 'integration'] as const)('restores %s callbacks over their original chat route', async (flow) => {
    const returnTo = '/chats/new?project=work#composer'
    if (flow === 'mcp') {
      setMcpOAuthState({ serverId: 'oauth:exa', stateNonce: 'matching', returnTo, startedAt: Date.now() })
    } else {
      setOAuthState({ provider: 'google', state: 'matching', returnContext: returnTo })
    }
    setCallbackUrl('?code=test-code&state=matching')
    renderCallback()
    await settleDeferredRedirect()
    expect(screen.getByTestId('chat-page')).toHaveAttribute('data-return', 'matching')
    expect(screen.getByTestId('chat-page')).toHaveAttribute('data-path', returnTo)
    expect(screen.queryByTestId('connections-page')).toBeNull()
  })

  it('claims a description-only error callback for the pending MCP handshake', async () => {
    // A non-compliant AS may redirect back with error_description but no error
    // param — the MCP claim must use the same coalesced error signal as the
    // navigation payload, or the callback leaks to the integrations flow and the
    // handshake stays pending.
    setMcpOAuthState({ serverId: 'server-1', stateNonce: 'nonce-xyz', startedAt: Date.now() })
    setCallbackUrl('?error_description=User+denied+access')
    renderCallback()

    await settleDeferredRedirect()

    expect(screen.getByTestId('connections-page')).toHaveTextContent('User denied access')
  })

  it('routes a description-only error to connections when no MCP handshake is pending', async () => {
    setCallbackUrl('?error_description=User+denied+access')
    renderCallback()

    await settleDeferredRedirect()

    expect(screen.getByTestId('connections-page')).toHaveTextContent('User denied access')
  })

  it('claims an error-only callback for the pending MCP handshake (existing behavior preserved)', async () => {
    setMcpOAuthState({ serverId: 'server-1', stateNonce: 'nonce-xyz', startedAt: Date.now() })
    setCallbackUrl('?error=access_denied')
    renderCallback()

    await settleDeferredRedirect()

    expect(screen.getByTestId('connections-page')).toHaveTextContent('access_denied')
  })

  it('hands a desktop relay callback to its loopback listener without routing in the app', async () => {
    replace.mockClear()
    setCallbackUrl('?code=test-code&state=loopback.17422.nonce&iss=https%3A%2F%2Fissuer.example')
    renderCallback()
    await settleDeferredRedirect()

    expect(replace).toHaveBeenCalledWith(
      'http://localhost:17422/?code=test-code&state=loopback.17422.nonce&iss=https%3A%2F%2Fissuer.example',
    )
    expect(screen.queryByTestId('connections-page')).toBeNull()
  })

  it('routes a callback whose state names an unregistered port like any other callback', async () => {
    replace.mockClear()
    setCallbackUrl('?code=test-code&state=loopback.8080.nonce')
    renderCallback()
    await settleDeferredRedirect()

    expect(replace).not.toHaveBeenCalled()
    expect(screen.getByTestId('connections-page')).toBeInTheDocument()
  })
})
