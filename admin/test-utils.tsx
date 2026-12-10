/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useConfigStore } from '@/api/config-store'
import { AdminFetchProvider } from './api/admin-fetch-context'
import { createClient } from '@/lib/http'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getFormatters, toDate } from '@/i18n/format'
import { getClock } from '@/testing-library'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, screen } from '@testing-library/react'
import { createContext, type ReactNode, useContext } from 'react'
import { createMemoryRouter, type InitialEntry, RouterProvider } from 'react-router'

const ChildrenContext = createContext<ReactNode>(null)

/** The router's only route: renders what the wrapper was given, so a rerender still reaches it. */
const Slot = () => useContext(ChildrenContext)

/**
 * A wrapper holding a data router, as the app's: the admin screens block a route change while they
 * hold edits, which a plain `MemoryRouter` can't do.
 */
export const createRouterWrapper = (initialEntries?: InitialEntry[]) => {
  const router = createMemoryRouter([{ path: '*', Component: Slot }], { initialEntries })
  return ({ children }: { children: ReactNode }) => (
    <ChildrenContext.Provider value={children}>
      <RouterProvider router={router} />
    </ChildrenContext.Provider>
  )
}

export type FakeRequest = { method: string; path: string; search: URLSearchParams; body: unknown }

export type FakeReply = { status?: number; body?: unknown }

/**
 * A wrapper for admin component tests: a signed-in admin, a router at `initialEntries`, and a fake
 * backend that records each request and answers through `respond`, which may hold a reply back.
 * It mints admin passes itself and leaves the app's session reads out, so `requests` holds only the
 * admin API's.
 * `queryClient` is exposed to inspect the caches.
 */
export const createAdminTestHarness = (
  respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = () => ({}),
  { initialEntries }: { initialEntries?: InitialEntry[] } = {},
) => {
  const requests: FakeRequest[] = []
  // The admin server shares the fake backend's base, so a reply is keyed on the same path either way.
  const baseUrl = 'http://backend.test/v1'
  useConfigStore.setState({ config: { ...useConfigStore.getState().config, adminApiUrl: baseUrl } })
  // One fake for both servers: the app client's mint and the admin client's requests.
  const fetch = async (input: RequestInfo | URL) => {
    const request = input as Request
    const url = new URL(request.url)
    if (url.pathname === '/v1/admin-pass') {
      return Response.json({
        pass: 'test-pass',
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        expiresIn: 300,
      })
    }
    const text = await request.text()
    const fake = {
      method: request.method,
      path: url.pathname.replace(/^\/v1\//, ''),
      search: url.searchParams,
      body: text ? JSON.parse(text) : undefined,
    }
    // The session reads the app makes on its own land in no particular order with the admin
    // requests, which wait for their pass.
    if (!fake.path.startsWith('api/auth/')) {
      requests.push(fake)
    }
    const { status = 200, body = {} } = await respond(fake)
    return new Response(status === 204 ? null : JSON.stringify(body), { status })
  }
  const http = createClient({ prefixUrl: baseUrl, fetch })
  const TestProvider = createTestProvider({
    httpClient: http,
    authClient: createMockAuthClient({
      session: { user: { id: 'admin-1', email: 'admin@example.com', roles: ['member', 'admin'] } },
    }),
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const RouterWrapper = createRouterWrapper(initialEntries)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TestProvider>
      <AdminFetchProvider value={fetch}>
        <QueryClientProvider client={queryClient}>
          <RouterWrapper>{children}</RouterWrapper>
        </QueryClientProvider>
      </AdminFetchProvider>
    </TestProvider>
  )
  return { wrapper, requests, queryClient }
}

/** Settle pending requests and timers under the suite's fake clock. */
export const flush = () =>
  act(async () => {
    await getClock().runAllAsync()
  })

/** A day button's accessible name, which says "Today, " and ", selected" around the date when they apply. */
const dayButtonName = (day: string) =>
  new RegExp(`^(Today, )?${day.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(, selected)?$`)

/**
 * Pick `day` (`YYYY-MM-DD`) in the empty `DateField` labelled `label`: open it, page from the current
 * month to the day's month, and click the day.
 */
export const pickDate = (label: string, day: string) => {
  const formatters = getFormatters('en')
  const date = toDate(day)
  const target = formatters.monthYear(date)
  const step = date > new Date() ? 'Next month' : 'Previous month'
  fireEvent.click(screen.getByLabelText(label))
  for (let pages = 0; screen.getByRole('grid').getAttribute('aria-label') !== target; pages++) {
    if (pages > 120) {
      throw new Error(`The calendar never reached ${target}`)
    }
    fireEvent.click(screen.getByRole('button', { name: step }))
  }
  fireEvent.click(screen.getByRole('button', { name: dayButtonName(formatters.date(date)) }))
}

/** The titles of the list's selectable rows in order; rows are named by their visible text, so this reads the title line. */
export const rowTitles = () =>
  screen
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('aria-pressed'))
    .map((button) => button.querySelector('.font-medium')?.textContent)
    .filter(Boolean)
