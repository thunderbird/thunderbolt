/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { i18n } from '@/i18n'
import { getFormatters } from '@/i18n/format'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Cloud, CloudAlert, CloudOff, Loader2 } from 'lucide-react'
import { type ReactElement, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router'

import { clearAllKeys, generateAK, mintDEK, storeAK, storeDEK } from '@/crypto'
import { useConfigStore } from '@/api/config-store'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { clearSessionEnded, markSessionEnded } from '@/lib/session-ended'
import { createTestProvider } from '@/test-utils/test-provider'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { getClock } from '@/testing-library'

// Per docs/internals/development/testing.md: do NOT mock app-internal modules. Real implementations
// are used via createTestProvider + SignInModalProvider + SidebarProvider. Modal components
// only render their dialog when `open={true}`, so leaving them real is harmless here.

import { SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { SignInModalProvider } from '@/contexts'
import type { AuthClient, HttpClient } from '@/contexts'
import { createClient } from '@/lib/http'
import { createMockHttpClient } from '@/test-utils/http-client'
import { getDatabaseInstance } from '@/db/database'
import type { DatabaseInterface } from '@/db/database-interface'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { isE2eeReady } from '@/hooks/use-e2ee-ready'
import { SidebarFooter, SyncStateIcon, syncStatusText } from './sidebar-footer'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

beforeEach(() => {
  useConfigStore.setState({ config: {}, configLoaded: true })
})

afterEach(() => {
  cleanup()
  restoreViewport()
  useConfigStore.setState({ config: {}, configLoaded: false })
})

const MobileSidebarStateProbe = () => {
  const { openMobile, setOpenMobile } = useSidebar()
  return (
    <>
      <button type="button" onClick={() => setOpenMobile(true)}>
        Open test sidebar
      </button>
      <output data-testid="mobile-sidebar-open">{String(openMobile)}</output>
    </>
  )
}

const renderWithProviders = (authClient: AuthClient, children?: ReactNode, httpClient?: HttpClient) => {
  const TestProvider = createTestProvider({ authClient, httpClient })
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter>
      <TestProvider>
        <SignInModalProvider>
          <SidebarProvider>{children}</SidebarProvider>
        </SignInModalProvider>
      </TestProvider>
    </MemoryRouter>
  )
  return render(
    <>
      <SidebarFooter />
      {children}
    </>,
    { wrapper: Wrapper },
  )
}

describe('SidebarFooter', () => {
  describe('anonymous users', () => {
    it('shows an icon-only Sign In affordance (treats anonymous as logged-out)', () => {
      const authClient = createMockAuthClient({
        session: { user: { id: 'anon-1', email: 'temp@anon.com', name: 'Anonymous', isAnonymous: true } },
      })
      renderWithProviders(authClient)
      const button = screen.getByRole('button', { name: 'Sign in' })
      expect(button).toBeInTheDocument()
      expect(button.textContent).toBe('')
      expect(button.className).toContain('w-[var(--touch-height-lg)]')
    })

    it('does NOT leak the synthetic anonymous email into the UI', () => {
      const authClient = createMockAuthClient({
        session: { user: { id: 'anon-1', email: 'temp@anon.com', name: 'Anonymous', isAnonymous: true } },
      })
      renderWithProviders(authClient)
      expect(screen.queryByText('temp@anon.com')).toBeNull()
    })

    it('does NOT show "Anonymous" as a logged-in display name', () => {
      const authClient = createMockAuthClient({
        session: { user: { id: 'anon-1', email: 'temp@anon.com', name: 'Anonymous', isAnonymous: true } },
      })
      renderWithProviders(authClient)
      expect(screen.queryByText('Anonymous')).toBeNull()
    })
  })

  describe('real authenticated users', () => {
    const session = { user: { id: 'real-1', email: 'user@example.com', name: 'Real User' } }

    it('shows the account pill with the display name and not the Sign In affordance', () => {
      const authClient = createMockAuthClient({
        session: { user: { id: 'real-1', email: 'user@example.com', name: 'Real User', isAnonymous: false } },
      })
      renderWithProviders(authClient)
      expect(screen.getByText('Real User')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    })

    it('falls back to the email when the account has no display name', () => {
      const authClient = createMockAuthClient({
        session: { user: { id: 'real-2', email: 'noname@example.com', isAnonymous: false } },
      })
      renderWithProviders(authClient)
      expect(screen.getByText('noname@example.com')).toBeInTheDocument()
    })

    it('collapses to an icon-only perfect circle when the display label is blank', () => {
      // OTP sign-ups get name '' (not null); the old pill kept its horizontal
      // padding and rendered a 48×32 oval around the cloud icon. Blank labels
      // must produce a square rounded-full icon-only control.
      const authClient = createMockAuthClient({
        session: { user: { id: 'real-3', email: '', name: '', isAnonymous: false } },
      })
      renderWithProviders(authClient)
      const button = screen.getByRole('button', { name: 'Account menu' })
      expect(button.className).toContain('h-[var(--touch-height-lg)]')
      expect(button.className).toContain('w-[var(--touch-height-lg)]')
      expect(button.querySelector('span')).toBeNull()
    })

    it.each([false, true])('dismisses the account surface without closing the sidebar (mobile: %s)', async (mobile) => {
      if (mobile) {
        forceMobileViewport()
      }
      renderWithProviders(createMockAuthClient({ session }), <MobileSidebarStateProbe />)
      fireEvent.click(screen.getByRole('button', { name: 'Open test sidebar' }))
      const trigger = screen.getByRole('button', { name: 'Account menu' })
      fireEvent.click(trigger)
      const menu = screen.getByRole('dialog', { name: 'Account menu' })
      expect(menu).toHaveAttribute('data-slot', mobile ? 'drawer-content' : 'popover-content')
      fireEvent.keyDown(menu, { key: 'Escape' })
      await act(async () => getClock().tickAsync(1000))

      expect(screen.queryByRole('dialog', { name: 'Account menu' })).toBeNull()
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('mobile-sidebar-open')).toHaveTextContent('true')
    })

    it.each([false, true])('opens logout once and cancels without signing out (mobile: %s)', async (mobile) => {
      if (mobile) {
        forceMobileViewport()
      }
      const signOut = mock(async () => ({ data: { success: true }, error: null }))
      const authClient = createMockAuthClient({ session, signOut })
      renderWithProviders(authClient)
      const trigger = screen.getByRole('button', { name: 'Account menu' })
      fireEvent.click(trigger)
      fireEvent.click(screen.getByRole('button', { name: 'Log out' }))
      await act(async () => getClock().tickAsync(1000))
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('dialog', { name: 'Account menu' })).toBeNull()
      const confirmation = screen.getByRole('dialog', { name: 'Log out' })
      fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }))
      await act(async () => getClock().tickAsync(1000))

      expect(screen.queryByRole('dialog', { name: 'Log out' })).toBeNull()
      expect(signOut).not.toHaveBeenCalled()
      expect(trigger).toHaveFocus()
      fireEvent.click(trigger)
      expect(screen.getByRole('dialog', { name: 'Account menu' })).toBeInTheDocument()
    })

    it.each([false, true])('shows sync status without an on/off switch (mobile: %s)', async (mobile) => {
      if (mobile) {
        forceMobileViewport()
      }
      useLocalSettingsStore.setState({ syncEnabled: false })
      renderWithProviders(createMockAuthClient({ session }))
      fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
      await act(async () => getClock().tickAsync(1000))
      expect(screen.getByText('Cloud Sync')).toBeInTheDocument()
      expect(screen.queryByRole('switch', { name: 'Enable cloud sync' })).toBeNull()
      expect(screen.getByText('Sync is off. You can enable it in Settings.')).toBeInTheDocument()
    })
  })

  describe('member usage', () => {
    const session = { user: { id: 'real-1', email: 'user@example.com', name: 'Real User' } }
    const usage = { fiveHour: 0.2, sevenDay: 0.1, month: 0.462, resetsAt: '2027-01-01T00:00:00.000Z' }

    const openMenu = async (httpClient: HttpClient) => {
      renderWithProviders(createMockAuthClient({ session }), undefined, httpClient)
      await act(async () => getClock().tickAsync(50))
      fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    }

    it('shows the usage block above Log out when the endpoint reports usage', async () => {
      await openMenu(createMockHttpClient({ usage }))

      const heading = screen.getByText('Your usage')
      const logout = screen.getByRole('button', { name: 'Log out' })
      expect(heading.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.getByText('46%')).toBeInTheDocument()
    })

    it('shows nothing when usage is hidden', async () => {
      await openMenu(createMockHttpClient({ usage: null }))

      expect(screen.queryByText('Your usage')).toBeNull()
    })

    it('shows nothing when no limit applies', async () => {
      await openMenu(createMockHttpClient({ usage: { ...usage, fiveHour: null, sevenDay: null, month: null } }))

      expect(screen.queryByText('Your usage')).toBeNull()
    })

    it('refreshes usage when the menu opens, so a settled request never shows its hold', async () => {
      let calls = 0
      const httpClient = createClient({
        prefixUrl: 'http://backend.test',
        fetch: async (input) => {
          if (!new Request(input).url.endsWith('/org/usage')) {
            return Response.json({})
          }
          calls += 1
          return Response.json({ usage: { ...usage, fiveHour: calls === 1 ? 1 : 0.2 } })
        },
      })
      renderWithProviders(createMockAuthClient({ session }), undefined, httpClient)
      await act(async () => getClock().tickAsync(50))
      expect(calls).toBe(1)

      fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
      await act(async () => getClock().tickAsync(50))

      expect(calls).toBe(2)
      expect(screen.queryByText('Limit reached')).toBeNull()
    })

    it('does not ask for usage when the session is anonymous', async () => {
      const paths: string[] = []
      const httpClient = createClient({
        prefixUrl: 'http://backend.test',
        fetch: async (input) => {
          paths.push(new URL(input instanceof Request ? input.url : input).pathname)
          return Response.json({ usage })
        },
      })
      const anonymous = createMockAuthClient({
        session: { user: { id: 'anon-1', email: 'temp@anon.com', name: 'Anonymous', isAnonymous: true } },
      })
      renderWithProviders(anonymous, undefined, httpClient)
      await act(async () => getClock().tickAsync(50))

      expect(paths).not.toContain('/org/usage')
    })
  })

  describe('minimal mode', () => {
    it('renders no account or cloud control', () => {
      useConfigStore.setState({ config: { minimalMode: true }, configLoaded: true })
      renderWithProviders(createMockAuthClient({ session: null }))

      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    })

    it('keeps the mobile New Chat button and drops every account control', () => {
      forceMobileViewport()
      useConfigStore.setState({ config: { minimalMode: true }, configLoaded: true })
      renderWithProviders(
        createMockAuthClient({ session: { user: { id: 'u1', email: 'real@example.com', name: 'Real' } } }),
      )

      expect(screen.getByRole('button', { name: 'New Chat' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Account menu' })).toBeNull()
      expect(screen.queryByText('Real')).toBeNull()
      expect(screen.queryByText('real@example.com')).toBeNull()
      expect(screen.queryByText('Cloud Sync')).toBeNull()
    })

    it('renders no footer on desktop', () => {
      useConfigStore.setState({ config: { minimalMode: true }, configLoaded: true })
      const { container } = renderWithProviders(createMockAuthClient({ session: null }))

      expect(container.querySelector('[data-sidebar="footer"]')).toBeNull()
    })

    it('waits for the config before painting the account control', () => {
      useConfigStore.setState({ config: {}, configLoaded: false })
      renderWithProviders(createMockAuthClient({ session: null }))

      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    })

    it.each([false, true])('renders from a persisted config before the fetch answers (minimal mode %s)', (minimal) => {
      useConfigStore.setState({ config: { minimalMode: minimal }, configLoaded: false })
      renderWithProviders(createMockAuthClient({ session: null }))

      expect(screen.queryByRole('button', { name: 'Sign in' }) !== null).toBe(!minimal)
    })

    it('paints the control once the first-ever fetch answers', () => {
      useConfigStore.setState({ config: {}, configLoaded: false })
      renderWithProviders(createMockAuthClient({ session: null }))
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()

      act(() => useConfigStore.getState().updateConfig({ minimalMode: false }))

      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    })

    it('renders the control when minimal mode is off', () => {
      useConfigStore.setState({ config: { minimalMode: false }, configLoaded: true })
      renderWithProviders(createMockAuthClient({ session: null }))

      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    })
  })

  describe('fully logged-out users', () => {
    it('shows the icon-only Sign In affordance', () => {
      const authClient = createMockAuthClient({ session: null })
      renderWithProviders(authClient)
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
      expect(screen.queryByText('Sign in')).toBeNull()
    })

    it('keeps the mobile sidebar open behind the sign-in modal', () => {
      forceMobileViewport()
      const authClient = createMockAuthClient({ session: null })
      renderWithProviders(authClient, <MobileSidebarStateProbe />)
      fireEvent.click(screen.getByRole('button', { name: 'Open test sidebar' }))
      expect(screen.getByTestId('mobile-sidebar-open')).toHaveTextContent('true')

      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

      expect(screen.getByRole('dialog', { name: 'Connect to Thunderbolt' })).toBeInTheDocument()
      expect(screen.getByTestId('mobile-sidebar-open')).toHaveTextContent('true')
    })
  })

  describe('after the server ended the session', () => {
    afterEach(clearSessionEnded)

    it('says the session ended and opens sign-in', () => {
      markSessionEnded('ada@example.com')
      renderWithProviders(createMockAuthClient({ session: null }))

      const button = screen.getByRole('button', { name: 'Session ended. Sign in again' })
      expect(button).toHaveTextContent('Session ended')
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()

      fireEvent.click(button)
      expect(screen.getByRole('dialog', { name: 'Connect to Thunderbolt' })).toBeInTheDocument()
    })

    it('keeps saying it after the sign-in dialog closes', () => {
      markSessionEnded()
      renderWithProviders(createMockAuthClient({ session: null }))

      fireEvent.click(screen.getByRole('button', { name: 'Session ended. Sign in again' }))
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

      expect(screen.getByRole('button', { name: 'Session ended. Sign in again' })).toBeInTheDocument()
    })
  })

  describe('pending session', () => {
    it('shows the loading indicator', () => {
      const authClient = createMockAuthClient({ session: null, isPending: true })
      renderWithProviders(authClient)
      expect(screen.getByText('Loading…')).toBeInTheDocument()
    })
  })
})

/** Renders a React element and returns its (single) SVG root. */
const renderSvg = (node: ReactElement): SVGSVGElement => {
  const { container } = render(node)
  const svg = container.querySelector('svg')
  if (!svg) {
    throw new Error('Expected the element to render an <svg>')
  }
  return svg as SVGSVGElement
}

/** SVG path data is a stable identity signal for lucide glyphs (unlike class strings). */
const pathData = (svg: SVGSVGElement): string[] =>
  Array.from(svg.querySelectorAll('path')).map((path) => path.getAttribute('d') ?? '')

const referencePaths = (icon: ReactElement): string[] => pathData(renderSvg(icon))

describe('SyncStateIcon', () => {
  it('renders CloudOff when signed out, regardless of sync state', () => {
    const svg = renderSvg(<SyncStateIcon isLoggedIn={false} syncEnabled={true} connectionStatus="connected" />)
    expect(pathData(svg)).toEqual(referencePaths(<CloudOff />))
    expect(svg.querySelector('linearGradient')).toBeNull()
  })

  it('renders CloudOff when signed in with sync disabled', () => {
    const svg = renderSvg(<SyncStateIcon isLoggedIn={true} syncEnabled={false} connectionStatus="connected" />)
    expect(pathData(svg)).toEqual(referencePaths(<CloudOff />))
  })

  it('renders a spinner while connecting', () => {
    const svg = renderSvg(<SyncStateIcon isLoggedIn={true} syncEnabled={true} connectionStatus="connecting" />)
    expect(pathData(svg)).toEqual(referencePaths(<Loader2 />))
    expect(svg.classList.contains('animate-spin')).toBe(true)
  })

  it('renders the warning CloudAlert when sync is on but not connected', () => {
    for (const connectionStatus of ['disconnected', 'not-configured'] as const) {
      const svg = renderSvg(<SyncStateIcon isLoggedIn={true} syncEnabled={true} connectionStatus={connectionStatus} />)
      expect(pathData(svg)).toEqual(referencePaths(<CloudAlert />))
      expect(svg.classList.contains('text-warning')).toBe(true)
    }
  })

  it('renders the brand-gradient cloud in the healthy connected state', () => {
    const svg = renderSvg(<SyncStateIcon isLoggedIn={true} syncEnabled={true} connectionStatus="connected" />)
    expect(pathData(svg)).toEqual(referencePaths(<Cloud />))
    expect(svg.querySelector('linearGradient')).not.toBeNull()
  })
})

describe('sync retry flow', () => {
  const loggedInAuthClient = () =>
    createMockAuthClient({
      session: { user: { id: 'real-1', email: 'user@example.com', name: 'Real User', isAnonymous: false } },
    })

  // The test database is bun-sqlite (no PowerSync instance), so usePowerSyncStatus
  // reports 'not-configured' — with sync enabled that is exactly the
  // "needs attention" state that surfaces the Retry button.
  //
  // The premise is a device that HOLDS its keyring but is offline, so one is
  // staged for real (fake-indexeddb) so the global encryption gate does not
  // open enrollment over the account menu; a keyless device is a different state.
  beforeEach(async () => {
    const ak = await generateAK()
    await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
    await storeDEK('0', (await mintDEK(ak, '0')).wrappedKey)
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', true)
  })

  afterEach(async () => {
    await clearAllKeys()
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
  })

  // The wizard cannot be dismissed while it prepares, so answer its encryption-metadata probe.
  const keylessSetupHttpClient = () => createMockHttpClient(null)
  // The footer polls member usage on an interval, so runAllAsync would never run out of timers.

  const openAccountMenu = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    await screen.findByText('Cloud Sync')
  }

  it('explains the browser requirement for a returning encrypted account instead of suggesting Retry', async () => {
    const previous = navigator.locks
    try {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: {} })
      renderWithProviders(loggedInAuthClient())
      await act(async () => {
        expect(await isE2eeReady()).toBe(true)
      })
      await openAccountMenu()
      expect(
        screen.getByText(
          'To use encrypted sync, open this app over HTTPS and use an up-to-date browser or operating system.',
        ),
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: previous })
    }
  })

  it('shows the offline warning and a Retry button when sync is enabled but not connected', async () => {
    renderWithProviders(loggedInAuthClient())
    await openAccountMenu()
    expect(screen.getByText('Offline. Changes will sync when back online.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
  })

  it('clicking Retry triggers a reconnect through the database singleton', async () => {
    // reconnectSync() reaches the registered database via getDatabaseInstance() and
    // calls its `reconnect` method when present. The bun-sqlite test database has no
    // reconnect, so attach one to observe the real code path — no module mocking.
    const database = getDatabaseInstance() as DatabaseInterface & { reconnect?: () => Promise<void> }
    let reconnectCalls = 0
    database.reconnect = async () => {
      reconnectCalls += 1
    }
    try {
      renderWithProviders(loggedInAuthClient())
      await openAccountMenu()
      fireEvent.click(screen.getByRole('button', { name: /Retry/ }))
      await waitFor(() => expect(reconnectCalls).toBe(1))
    } finally {
      delete database.reconnect
    }
  })

  it('shows sync as off while the keyring is gone, and dismissing the wizard turns the preference off', async () => {
    await clearAllKeys()
    renderWithProviders(loggedInAuthClient(), undefined, keylessSetupHttpClient())
    // The re-enrollment prompt opens the wizard on its own, with the preference still on.
    await act(async () => getClock().runToLastAsync())
    const wizard = screen.getByRole('dialog', { name: 'Set up encrypted sync' })
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)

    fireEvent.click(within(wizard).getByRole('button', { name: 'Close' }))
    await act(async () => getClock().runToLastAsync())

    expect(screen.queryByRole('dialog', { name: 'Set up encrypted sync' })).toBeNull()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(false)
    await openAccountMenu()
    expect(screen.getByText('Sync is off. You can enable it in Settings.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
  })

  it('offers no Retry while the keyring is gone, since a reconnect can only fail', async () => {
    await clearAllKeys()
    renderWithProviders(loggedInAuthClient(), undefined, keylessSetupHttpClient())
    // The wizard the re-enrollment prompt opens is still up, with the preference still on.
    await act(async () => getClock().runToLastAsync())
    expect(screen.getByRole('dialog', { name: 'Set up encrypted sync' })).toBeInTheDocument()
    expect(useLocalSettingsStore.getState().syncEnabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Account menu', hidden: true }))
    await act(async () => getClock().runToLastAsync())

    expect(screen.getByText('Sync is off. You can enable it in Settings.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry/, hidden: true })).toBeNull()
  })

  it('treats a device that kept its AK but lost its wrapped DEKs as syncing, since the connect restores them', async () => {
    await clearAllKeys()
    await storeAK(await generateAK(), { keyVersion: null, primaryKeyId: '0' })
    renderWithProviders(loggedInAuthClient(), undefined, keylessSetupHttpClient())
    await act(async () => getClock().runToLastAsync())

    fireEvent.click(screen.getByRole('button', { name: 'Account menu', hidden: true }))
    await act(async () => getClock().runToLastAsync())

    // Not the keyless "Sync is off" state: the preference is on and the device can connect.
    expect(screen.queryByText('Sync is off. You can enable it in Settings.')).toBeNull()
    expect(screen.getByText('Offline. Changes will sync when back online.')).toBeInTheDocument()
  })

  it('does not offer Retry when sync is disabled', async () => {
    useLocalSettingsStore.getState().setLocalSetting('syncEnabled', false)
    renderWithProviders(loggedInAuthClient())
    await openAccountMenu()
    expect(screen.getByText('Sync is off. You can enable it in Settings.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
  })
})

describe('syncStatusText', () => {
  // Pinned rather than negotiated so the relative-time assertions below don't
  // depend on the host's locale.
  const formatters = getFormatters('en')

  it('pitches sync when it is off', () => {
    expect(syncStatusText(i18n, formatters, false, 'disconnected', false, null, null)).toBe(
      'Sync is off. You can enable it in Settings.',
    )
  })

  it('reports connecting and offline states', () => {
    expect(syncStatusText(i18n, formatters, true, 'connecting', false, null, null)).toBe('Connecting…')
    expect(syncStatusText(i18n, formatters, true, 'disconnected', false, null, null)).toBe(
      'Offline. Changes will sync when back online.',
    )
  })

  it('reports a fresh sync as "Just synced"', () => {
    expect(syncStatusText(i18n, formatters, true, 'connected', true, new Date(Date.now() - 5_000), null)).toBe(
      'Just synced',
    )
  })

  it('reports an older sync as relative time', () => {
    expect(syncStatusText(i18n, formatters, true, 'connected', true, new Date(Date.now() - 10 * 60_000), null)).toBe(
      'Synced 10 minutes ago',
    )
  })

  it('reports a running download as Syncing… even after an earlier sync', () => {
    const text = syncStatusText(i18n, formatters, true, 'connected', true, new Date(Date.now() - 86_400_000), 0.42)
    expect(text).toBe('Syncing… 42%')
    expect(text).not.toMatch(/Synced/)
  })

  it('reports the first download as Syncing… 0%', () => {
    expect(syncStatusText(i18n, formatters, true, 'connected', false, null, 0)).toBe('Syncing… 0%')
  })

  it('reports offline ahead of a stale download fraction', () => {
    expect(syncStatusText(i18n, formatters, true, 'disconnected', true, null, 0.42)).toBe(
      'Offline. Changes will sync when back online.',
    )
  })

  it('falls back to Connected before the first sync lands', () => {
    expect(syncStatusText(i18n, formatters, true, 'connected', false, null, null)).toBe('Connected')
  })
})
