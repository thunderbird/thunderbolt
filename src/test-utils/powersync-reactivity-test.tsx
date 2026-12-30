/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MemoryRouter, Route, Routes } from 'react-router'
import { act, render, type RenderOptions, type RenderResult } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { setTimeout as delay } from 'node:timers/promises'
import { getClock } from '@/testing-library'
import { HttpClientProvider } from '@/contexts/http-client-context'
import { ProxyFetchProvider } from '@/lib/proxy-fetch-context'
import { createMockHttpClient } from './http-client'
import { PowerSyncReactivityTestProvider } from './powersync-mock'
import { mockProxyFetch } from './proxy-fetch'

/**
 * Poll with fake timer progress and a real deadline, so native database/crypto work can settle.
 * Avoids waitFor's jest.advanceTimersByTime issues in Bun.
 */
export const waitForElement = async (getElement: () => HTMLElement | null, timeoutMs = 2000): Promise<HTMLElement> => {
  const clock = getClock()
  const start = performance.now()
  while (performance.now() - start < timeoutMs) {
    try {
      const el = getElement()
      if (el) {
        return el
      }
    } catch {
      // not found yet
    }
    await act(async () => {
      // Native work (e.g. Web Crypto) needs real time; fake timers alone can exhaust
      // the deadline before it finishes. Keep virtual time close to elapsed time.
      await delay(10)
      await clock.tickAsync(10)
    })
  }
  const element = getElement()
  if (!element) {
    throw new Error(`Element did not appear within ${timeoutMs} ms`)
  }
  return element
}

type RenderWithReactivityOptions = RenderOptions & {
  /** Route path for MemoryRouter (e.g. '/settings/models/123') */
  route?: string
  /** Route path pattern for params (e.g. '/settings/models/:modelId'). Defaults to '*' */
  routePath?: string
  /** Table names for PowerSync reactivity (e.g. ['models']) */
  tables?: string[]
}

/**
 * Renders a component with PowerSyncReactivityTestProvider, a mock HttpClient and optional MemoryRouter.
 * Returns render result plus triggerChange for reactivity tests.
 *
 * @example
 * ```tsx
 * const { getByText, triggerChange } = renderWithReactivity(<ModelDetailPage />, {
 *   route: '/settings/models/123',
 *   routePath: '/settings/models/:modelId',
 *   tables: ['models'],
 * })
 * await updateModel('123', { name: 'Updated' })
 * triggerChange(['models'])
 * await waitFor(() => expect(getByText('Updated')).toBeInTheDocument())
 * ```
 */
export const renderWithReactivity = (
  ui: ReactElement,
  options: RenderWithReactivityOptions = {},
): RenderResult & { triggerChange: (tables: string[]) => void } => {
  const { route, routePath = '*', tables = [], wrapper: InnerWrapper, ...renderOptions } = options

  const triggerChangeRef = { current: null as ((tables: string[]) => void) | null }

  const Wrapper = ({ children }: { children: ReactNode }) => {
    const content = route ? (
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path={routePath} element={children} />
        </Routes>
      </MemoryRouter>
    ) : (
      children
    )

    return (
      <PowerSyncReactivityTestProvider tables={tables} triggerChangeRef={triggerChangeRef}>
        <HttpClientProvider httpClient={createMockHttpClient()}>
          <ProxyFetchProvider proxyFetch={mockProxyFetch}>
            {InnerWrapper ? <InnerWrapper>{content}</InnerWrapper> : content}
          </ProxyFetchProvider>
        </HttpClientProvider>
      </PowerSyncReactivityTestProvider>
    )
  }

  const result = render(ui, {
    ...renderOptions,
    wrapper: Wrapper,
  })

  const triggerChange = (tablesToTrigger: string[]) => {
    if (!triggerChangeRef.current) {
      throw new Error('triggerChange not yet available - ensure PowerSyncReactivityTestProvider has mounted')
    }
    triggerChangeRef.current(tablesToTrigger)
  }

  return { ...result, triggerChange }
}
