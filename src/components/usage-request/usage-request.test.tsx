/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createClient } from '@/lib/http'
import { refetchIntervalMs, useMemberUsage } from '@/org/use-member-usage'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { focusManager, onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { UsageRequest } from './usage-request'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
afterEach(cleanup)

const member = { id: 'member', email: 'member@example.test' }
const settle = () => act(async () => getClock().tickAsync(50))
const ask = () => screen.getByRole('button', { name: 'Ask for more' })

const renderRequest = async (
  respond: (method: string) => Response | Promise<Response>,
  session: { user: typeof member & { isAnonymous?: boolean } } | null = { user: member },
  element = <UsageRequest />,
) => {
  const calls: string[] = []
  const httpClient = createClient({
    prefixUrl: 'http://backend.test',
    fetch: async (input) => {
      const request = new Request(input)
      if (request.url.endsWith('/org/usage')) {
        calls.push('usage')
        return Response.json({ usage: null })
      }
      if (!request.url.endsWith('/org/usage-request')) {
        return Response.json({})
      }
      calls.push(request.method)
      return respond(request.method)
    },
  })
  const authClient = createMockAuthClient({ session })
  const view = render(element, { wrapper: createTestProvider({ httpClient, authClient }) })
  await settle()
  return { calls, rerender: view.rerender }
}

const available = () => Response.json({ status: 'available' })

const BothSurfaces = ({ reached = true }: { reached?: boolean }) => {
  useMemberUsage(true)
  return (
    <>
      <UsageRequest reached={reached} />
      <UsageRequest />
    </>
  )
}

describe('UsageRequest', () => {
  it.each([null, { user: { ...member, isAnonymous: true } }])(
    'skips status without a member session (%j)',
    async (session) => {
      const { calls } = await renderRequest(available, session)
      expect(calls).toEqual([])
      expect(screen.queryByText('Ask for more')).toBeNull()
    },
  )

  it.each([403, 404, 200])('hides unavailable status (%i)', async (status) => {
    const { calls } = await renderRequest(() => Response.json({ status: 'unavailable' }, { status }))
    expect(calls).toEqual(['GET'])
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shares a status check, disables both buttons while sending and refreshes usage and status on 204', async () => {
    const response = Promise.withResolvers<Response>()
    let pending = false
    const { calls } = await renderRequest(
      (method) => {
        if (method === 'POST') {
          return response.promise
        }
        return pending ? Response.json({ status: 'pending' }) : available()
      },
      { user: member },
      <BothSurfaces />,
    )
    const actions = screen.getAllByRole('button', { name: 'Ask for more' })
    expect(actions).toHaveLength(2)
    fireEvent.click(actions[0])
    await settle()
    for (const action of actions) {
      expect(action).toBeDisabled()
    }
    pending = true
    response.resolve(new Response(null, { status: 204 }))
    await settle()
    expect(screen.getAllByRole('status').map((item) => item.textContent)).toEqual(['Request sent', 'Request sent'])
    expect(screen.queryByRole('button')).toBeNull()
    expect(calls.sort()).toEqual(['GET', 'GET', 'POST', 'usage', 'usage'])
  })

  it.each([
    [500, true],
    [403, false],
    [404, false],
  ])('shows a sent request after a %i on the status refresh: %p', async (failure, stays) => {
    let sent = false
    const { calls } = await renderRequest((method) => {
      if (method === 'POST') {
        sent = true
        return new Response(null, { status: 204 })
      }
      return sent ? new Response(null, { status: failure }) : available()
    })
    fireEvent.click(ask())
    await settle()
    expect(calls.filter((call) => call === 'GET').length).toBeGreaterThan(1)
    expect(screen.queryByText('Request sent') !== null).toBe(stays)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('refreshes usage and eligibility on conflict and keeps the message when usage drops below the limit', async () => {
    let reached = true
    const { calls, rerender } = await renderRequest(
      (method) => {
        if (method === 'GET') {
          return reached ? available() : Response.json({ status: 'unavailable' })
        }
        reached = false
        return new Response(null, { status: 409 })
      },
      { user: member },
      <BothSurfaces />,
    )
    fireEvent.click(screen.getAllByRole('button')[0])
    await settle()
    expect(calls.sort()).toEqual(['GET', 'GET', 'POST', 'usage', 'usage'])
    expect(screen.getByRole('status')).toHaveTextContent("You're below your limit again.")
    expect(screen.queryByRole('button')).toBeNull()
    rerender(<BothSurfaces reached={false} />)
    expect(screen.getByRole('status')).toHaveTextContent("You're below your limit again.")
    expect(screen.queryByRole('button')).toBeNull()

    reached = true
    rerender(<BothSurfaces />)
    await settle()
    expect(screen.getAllByRole('button', { name: 'Ask for more' })).toHaveLength(2)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('checks a pending request again until an admin decides it, then stops', async () => {
    let status = 'pending'
    const { calls } = await renderRequest(() => Response.json({ status }))
    expect(screen.getByRole('status')).toHaveTextContent('Request sent')
    status = 'available'
    await act(async () => getClock().tickAsync(refetchIntervalMs))
    expect(ask()).toBeEnabled()
    await act(async () => getClock().tickAsync(refetchIntervalMs * 2))
    expect(calls).toEqual(['GET', 'GET'])
  })

  it.each([403, 404])('stops checking a pending request once the server refuses it with %i', async (refusal) => {
    let refused = false
    const { calls } = await renderRequest(() =>
      refused ? new Response(null, { status: refusal }) : Response.json({ status: 'pending' }),
    )
    refused = true
    await act(async () => getClock().tickAsync(refetchIntervalMs))
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => getClock().tickAsync(refetchIntervalMs * 2))
    expect(calls).toEqual(['GET', 'GET'])
  })

  it('checks a pending request at once while offline instead of pausing it for another account', async () => {
    const { calls } = await renderRequest(() => Response.json({ status: 'pending' }))
    onlineManager.setOnline(false)
    try {
      await act(async () => getClock().tickAsync(refetchIntervalMs))
      expect(calls).toEqual(['GET', 'GET'])
      expect(screen.getByRole('status')).toHaveTextContent('Request sent')
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it.each([403, 404])('hides the request if submission returns %i', async (status) => {
    await renderRequest((method) => (method === 'GET' ? available() : new Response(null, { status })))
    fireEvent.click(ask())
    await settle()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([403, 404])('keeps the request hidden when a status check answers after a %i submission', async (status) => {
    const late = Promise.withResolvers<Response>()
    let checks = 0
    await renderRequest((method) => {
      if (method === 'POST') {
        return new Response(null, { status })
      }
      checks += 1
      return checks === 1 ? available() : late.promise
    })
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await settle()
    expect(checks).toBe(2)
    try {
      fireEvent.click(ask())
      await settle()
      late.resolve(available())
      await settle()
      expect(screen.queryByRole('button')).toBeNull()
    } finally {
      focusManager.setFocused(undefined)
    }
  })

  it('sends a request at once while offline instead of queueing it for later', async () => {
    const { calls } = await renderRequest((method) =>
      method === 'GET' ? available() : new Response(null, { status: 500 }),
    )
    onlineManager.setOnline(false)
    try {
      fireEvent.click(ask())
      await settle()
      expect(calls).toEqual(['GET', 'POST'])
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send your request. Try again.")
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it('allows another attempt after failure and drops errors and pending status across identities', async () => {
    const session = { user: member }
    const cloudUrl = useLocalSettingsStore.getState().cloudUrl
    const { rerender } = await renderRequest((method) => {
      if (method === 'POST') {
        return new Response(null, { status: 500 })
      }
      return session.user === member ? available() : Response.json({ status: 'pending' })
    }, session)
    fireEvent.click(ask())
    await settle()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send your request. Try again.")
    expect(ask()).toBeEnabled()

    session.user = { ...member, id: 'another' }
    rerender(<UsageRequest />)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent('Request sent')
    try {
      act(() => useLocalSettingsStore.setState({ cloudUrl: 'https://other.example.test' }))
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      act(() => useLocalSettingsStore.setState({ cloudUrl }))
    }
  })
})
