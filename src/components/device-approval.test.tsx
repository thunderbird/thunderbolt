/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { clearAllKeys, markAKUnverified } from '@/crypto'
import { SignInModalProvider } from '@/contexts'
import { showSignInModalEvent } from '@/hooks/use-credential-events'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { setAuthToken } from '@/lib/auth-token'
import { saveDeviceApprovalReturn, takeDeviceApprovalReturn } from '@/lib/device-approval-return'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { DeviceApproval } from './device-approval'

type FetchResult = { data: unknown; error: unknown }
type Handlers = Partial<Record<string, () => FetchResult | Promise<FetchResult>>>

const NavigationSpy = ({ onLocationChange }: { onLocationChange: (location: string) => void }) => {
  const location = useLocation()
  onLocationChange(`${location.pathname}${location.search}`)
  return null
}

const authedSession = { user: { id: 'user-1', email: 'user@example.com' }, session: { id: 'session-1' } }
const anonymousSession = {
  user: { id: 'anonymous-1', email: 'anonymous@example.com', isAnonymous: true },
}

const makeFetch = (handlers: Handlers) =>
  mock(async (path: string) => (handlers[path] ?? (() => ({ data: null, error: null })))())

const pendingVerify: Handlers = {
  '/device': () => ({ data: { user_code: 'ABCD1234', status: 'pending' }, error: null }),
}

describe('DeviceApproval', () => {
  const originalLocalSettings = useLocalSettingsStore.getState()

  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  afterEach(async () => {
    await resetTestDatabase()
    await clearAllKeys()
    cleanup()
    localStorage.clear()
    useLocalSettingsStore.setState(originalLocalSettings)
  })

  const renderPage = ({
    code,
    session = authedSession,
    handlers = {},
  }: {
    code?: string
    session?: typeof authedSession | typeof anonymousSession | null
    handlers?: Handlers
  }) => {
    const url = code ? `/device?user_code=${code}` : '/device'
    const fetch = makeFetch(handlers)
    const authClient = createMockAuthClient({ session, fetch })

    let lastLocation = url
    const TestProvider = createTestProvider({ authClient })
    const page = (
      <>
        <DeviceApproval />
        <NavigationSpy onLocationChange={(location) => (lastLocation = location)} />
      </>
    )

    const { rerender } = render(page, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={[url]}>
          <TestProvider>
            <SignInModalProvider>{children}</SignInModalProvider>
          </TestProvider>
        </MemoryRouter>
      ),
    })

    return { fetch, getLastLocation: () => lastLocation, rerender: (ui: ReactNode = page) => rerender(ui) }
  }

  const flush = async () => {
    await act(async () => {
      await getClock().runAllAsync()
    })
  }

  it('admits only one approve-or-deny action before the disabled state renders', async () => {
    const approval = Promise.withResolvers<FetchResult>()
    const { fetch } = renderPage({
      code: 'ABCD1234',
      handlers: {
        ...pendingVerify,
        '/device/approve': () => approval.promise,
        '/device/deny': () => ({ data: { success: true }, error: null }),
      },
    })
    await flush()
    const approve = screen.getByRole('button', { name: 'Approve' })
    const deny = screen.getByRole('button', { name: 'Deny' })
    act(() => {
      fireEvent.click(approve)
      fireEvent.click(deny)
    })
    // The approve call first reads this device's key-trust marker. Fake IndexedDB
    // runs on real setImmediate ticks, which the fake clock does not drive.
    await act(async () => {
      for (let tick = 0; tick < 50 && !fetch.mock.calls.some(([path]) => path === '/device/approve'); tick++) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    })
    expect(fetch.mock.calls.filter(([path]) => path === '/device/approve')).toHaveLength(1)
    expect(fetch.mock.calls.filter(([path]) => path === '/device/deny')).toHaveLength(0)
    await act(async () => {
      approval.resolve({ data: { success: true }, error: null })
      await getClock().runAllAsync()
    })
    expect(screen.getByText('Sign-in approved')).toBeInTheDocument()
  })

  it('admits only one manual verification before the form rerenders', async () => {
    const verification = Promise.withResolvers<FetchResult>()
    const { fetch } = renderPage({ handlers: { '/device': () => verification.promise } })
    await flush()
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'ABCD1234' } })
    const form = screen.getByLabelText('Code').closest('form')!
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    expect(fetch.mock.calls.filter(([path]) => path === '/device')).toHaveLength(1)
    await act(async () => {
      verification.resolve({ data: { status: 'pending' }, error: null })
      await getClock().runAllAsync()
    })
    expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
  })

  describe('authentication gate', () => {
    // A brand-new web browser: no server chosen, so the auth gate lets everyone through to `/`.
    it('offers sign-in in place, without leaving the page, to a signed-out visitor in local mode', async () => {
      useLocalSettingsStore.setState({ cloudUrl: '', localMode: true })
      const { fetch, getLastLocation } = renderPage({ code: 'ABCD1234', session: null })
      await flush()

      expect(screen.getByText('Sign in to continue')).toBeInTheDocument()
      expect(getLastLocation()).toBe('/device?user_code=ABCD1234')
      expect(fetch).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
      expect(await screen.findByRole('dialog', { name: 'Connect to Thunderbolt' })).toBeInTheDocument()
      expect(getLastLocation()).toBe('/device?user_code=ABCD1234')
    })

    it('offers real sign-in in place for an anonymous session without claiming the code', async () => {
      const { fetch, getLastLocation } = renderPage({ code: 'ABCD1234', session: anonymousSession })
      await flush()

      expect(screen.getByText('Sign in to continue')).toBeInTheDocument()
      expect(screen.queryByRole('dialog', { name: 'Sign In' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
      expect(screen.getByRole('dialog', { name: 'Sign In' })).toBeInTheDocument()
      expect(getLastLocation()).toBe('/device?user_code=ABCD1234')
      expect(fetch).not.toHaveBeenCalled()
    })

    it('stashes the return URL when sign-in starts, so a redirecting sign-in comes back to the code', () => {
      renderPage({ code: 'ABCD1234', session: null })
      expect(takeDeviceApprovalReturn()).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
      expect(takeDeviceApprovalReturn()).toBe('/device?user_code=ABCD1234')
    })

    it('stashes the return URL when a session expiry opens sign-in over the approval', async () => {
      renderPage({ code: 'ABCD1234', handlers: pendingVerify })
      await flush()
      expect(takeDeviceApprovalReturn()).toBeNull()

      act(() => {
        window.dispatchEvent(new CustomEvent(showSignInModalEvent))
      })
      expect(takeDeviceApprovalReturn()).toBe('/device?user_code=ABCD1234')
    })

    // One expiry can open sign-in in several approval tabs; the tab the user is in owns the stash.
    it('stashes the return URL only while this tab has focus', async () => {
      const hasFocus = spyOn(document, 'hasFocus').mockReturnValue(false)
      try {
        renderPage({ code: 'ABCD1234', handlers: pendingVerify })
        await flush()
        act(() => {
          window.dispatchEvent(new CustomEvent(showSignInModalEvent))
        })
        expect(takeDeviceApprovalReturn()).toBeNull()

        act(() => {
          window.dispatchEvent(new Event('focus'))
        })
        expect(takeDeviceApprovalReturn()).toBe('/device?user_code=ABCD1234')
      } finally {
        hasFocus.mockRestore()
      }
    })

    // The CLI prints the bare URL as its fallback, so the user may arrive with no code.
    it('stashes the bare page too, so a redirecting sign-in comes back to the code field', () => {
      renderPage({ session: null })
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

      expect(takeDeviceApprovalReturn()).toBe('/device')
    })

    it('clears the stash once a real session reaches the approval', async () => {
      saveDeviceApprovalReturn('/device?user_code=ABCD1234')
      renderPage({ code: 'ABCD1234', handlers: pendingVerify })
      await flush()

      expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
      expect(takeDeviceApprovalReturn()).toBeNull()
    })

    // The client can still hold a session the server already deleted, seeded from the session cache.
    it('asks for sign-in when the server rejects the session, then claims the same code under the new one', async () => {
      const session = { ...authedSession, session: { id: 'rejected-session' } }
      const approveResults: FetchResult[] = [
        { data: null, error: { error: 'unauthorized', status: 401 } },
        { data: { success: true }, error: null },
      ]
      const { fetch, rerender } = renderPage({
        code: 'ABCD1234',
        session,
        handlers: { ...pendingVerify, '/device/approve': () => approveResults.shift()! },
      })
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
      await flush()

      expect(screen.getByText('Sign in to continue')).toBeInTheDocument()
      expect(screen.queryByText("Code didn't work")).not.toBeInTheDocument()

      session.session.id = 'fresh-session'
      rerender()
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
      await flush()

      expect(screen.getByText('Sign-in approved')).toBeInTheDocument()
      expect(fetch.mock.calls.filter(([path]) => path === '/device')).toHaveLength(2)
      expect(fetch).toHaveBeenLastCalledWith('/device/approve', { method: 'POST', body: { userCode: 'ABCD1234' } })
    })

    // An SSO cookie session can receive its bearer while a claim is in flight: same session, new token.
    it('claims the code again when the token changed mid-call and the browser still holds one', async () => {
      setAuthToken('new-token')
      const claims = [
        (): FetchResult => {
          throw new DOMException('Auth session changed while the request was pending', 'AbortError')
        },
        (): FetchResult => ({ data: { user_code: 'ABCD1234', status: 'pending' }, error: null }),
      ]
      const { fetch } = renderPage({ code: 'ABCD1234', handlers: { '/device': () => claims.shift()!() } })
      await flush()

      expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
      expect(screen.queryByText('Sign in to continue')).not.toBeInTheDocument()
      expect(fetch.mock.calls.filter(([path]) => path === '/device')).toHaveLength(2)
    })

    // The page is a lazy chunk, so the sign-in modal a session expiry opens can be up before it mounts.
    it('stays closed while the sign-in modal is open, even when it mounts after it', async () => {
      // Local mode, so dismissing the expiry modal keeps the user here instead of redirecting.
      useLocalSettingsStore.setState({ localMode: true })
      const { rerender } = renderPage({ code: 'ABCD1234', handlers: pendingVerify })
      rerender(null)
      act(() => {
        window.dispatchEvent(new CustomEvent(showSignInModalEvent))
      })
      rerender()
      await flush()

      expect(screen.getByRole('dialog', { name: 'Sign In' })).toBeInTheDocument()
      expect(screen.queryByText('Approve CLI sign-in?')).not.toBeInTheDocument()

      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Sign In' }), { key: 'Escape' })
      await flush()

      expect(screen.queryByRole('dialog', { name: 'Sign In' })).not.toBeInTheDocument()
      expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
    })
  })

  describe('verify + confirm', () => {
    it('claims the code on mount and shows the approval prompt with the code', async () => {
      const { fetch } = renderPage({ code: 'ABCD1234', handlers: pendingVerify })
      await flush()

      expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
      expect(screen.getByText('ABCD1234')).toBeInTheDocument()
      expect(fetch).toHaveBeenCalledWith('/device', { method: 'GET', query: { user_code: 'ABCD1234' } })
    })

    it('shows a manual entry form when no code is in the URL', async () => {
      renderPage({})
      await flush()

      expect(screen.getByText('Sign in to the CLI')).toBeInTheDocument()
      expect(screen.getByLabelText('Code')).toBeInTheDocument()
    })

    it('normalizes a typed code through verify AND approve', async () => {
      const { fetch } = renderPage({
        handlers: { ...pendingVerify, '/device/approve': () => ({ data: { success: true }, error: null }) },
      })
      await flush()

      fireEvent.change(screen.getByLabelText('Code'), { target: { value: ' abcd-1234 ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
      await flush()

      // Both the verify (query) and approve (body) must carry the normalized code,
      // not the raw " abcd-1234 " the user typed.
      expect(fetch).toHaveBeenCalledWith('/device', { method: 'GET', query: { user_code: 'ABCD-1234' } })
      expect(fetch).toHaveBeenCalledWith('/device/approve', { method: 'POST', body: { userCode: 'ABCD-1234' } })
    })
  })

  describe('approve', () => {
    it('disables Approve on an unverified device', async () => {
      await markAKUnverified()
      const { fetch } = renderPage({ code: 'ABCD1234', handlers: pendingVerify })
      await act(async () => {
        for (
          let tick = 0;
          tick < 50 &&
          !screen.queryByText(
            "This device can't approve sign-ins because its encryption keys couldn't be verified. Approve from a device that was trusted before.",
          );
          tick++
        ) {
          await new Promise((resolve) => setImmediate(resolve))
          await getClock().runAllAsync()
        }
      })

      const approve = screen.getByRole('button', { name: 'Approve' })
      expect(approve).toBeDisabled()
      expect(approve).toHaveAccessibleDescription(
        "This device can't approve sign-ins because its encryption keys couldn't be verified. Approve from a device that was trusted before.",
      )
      expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
      expect(fetch.mock.calls.some(([path]) => path === '/device/approve')).toBe(false)
    })

    it('approves and tells the user to return to their terminal', async () => {
      const { fetch } = renderPage({
        code: 'ABCD1234',
        handlers: { ...pendingVerify, '/device/approve': () => ({ data: { success: true }, error: null }) },
      })
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
      await flush()

      expect(screen.getByText('Sign-in approved')).toBeInTheDocument()
      expect(screen.getByText('You can return to your terminal.')).toBeInTheDocument()
      const successIcon = screen.getByText('Sign-in approved').closest('[role="dialog"]')?.querySelector('svg')
      expect(successIcon?.querySelector('linearGradient')).toBeInTheDocument()
      expect(successIcon).toHaveAttribute('aria-hidden', 'true')
      expect(fetch).toHaveBeenCalledWith('/device/approve', { method: 'POST', body: { userCode: 'ABCD1234' } })
    })
  })

  describe('deny', () => {
    it('denies and shows the denied state', async () => {
      const { fetch } = renderPage({
        code: 'ABCD1234',
        handlers: { ...pendingVerify, '/device/deny': () => ({ data: { success: true }, error: null }) },
      })
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
      await flush()

      expect(screen.getByText('Sign-in denied')).toBeInTheDocument()
      expect(fetch).toHaveBeenCalledWith('/device/deny', { method: 'POST', body: { userCode: 'ABCD1234' } })
    })
  })

  describe('error states', () => {
    it('shows an expired state when the code has expired', async () => {
      renderPage({
        code: 'ABCD1234',
        handlers: {
          '/device': () => ({ data: null, error: { error: 'expired_token', status: 400 } }),
        },
      })
      await flush()

      expect(screen.getByText('Request expired')).toBeInTheDocument()
    })

    it('shows an invalid state for an unknown code', async () => {
      renderPage({
        code: 'ABCD1234',
        handlers: {
          '/device': () => ({ data: null, error: { error: 'invalid_request', status: 400 } }),
        },
      })
      await flush()

      expect(screen.getByText("Code didn't work")).toBeInTheDocument()
    })

    it('names a rate limit and retries the same code instead of asking for a new one', async () => {
      const verifyResults: FetchResult[] = [
        { data: null, error: { error: 'Too many requests. Please try again later.', status: 429 } },
        { data: { user_code: 'ABCD1234', status: 'pending' }, error: null },
      ]
      const { fetch } = renderPage({ code: 'ABCD1234', handlers: { '/device': () => verifyResults.shift()! } })
      await flush()

      expect(screen.getByText('Too many requests')).toBeInTheDocument()
      expect(screen.getByText('Too many requests. Please try again in a moment.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Enter a different code' })).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await flush()

      expect(screen.getByText('Approve CLI sign-in?')).toBeInTheDocument()
      expect(fetch.mock.calls.filter(([path]) => path === '/device')).toHaveLength(2)
      expect(fetch).toHaveBeenLastCalledWith('/device', { method: 'GET', query: { user_code: 'ABCD1234' } })
    })
  })
})
