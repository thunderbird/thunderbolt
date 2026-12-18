/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes, type InitialEntry } from 'react-router'

type InRouteProps = {
  /** The route pattern the children render under, e.g. `/settings/models/*`. */
  path: string
  /** The starting URL; defaults to the pattern with its splat dropped. */
  initialEntry?: InitialEntry
  children: ReactNode
}

/**
 * Renders children as the element of one matched route, so `useParams` (including a `*` splat)
 * and navigation to sibling URLs under the same pattern behave as they do in the app.
 */
export const InRoute = ({ path, initialEntry = path.replace(/\/\*$/, ''), children }: InRouteProps) => (
  <MemoryRouter initialEntries={[initialEntry]}>
    <Routes>
      <Route path={path} element={children} />
    </Routes>
  </MemoryRouter>
)

/** A `renderHook` wrapper: `InRoute` inside another wrapper (usually `createTestProvider()`). */
export const createRouteWrapper =
  (path: string, Outer: (props: { children: ReactNode }) => ReactNode) =>
  ({ children }: { children: ReactNode }) => (
    <Outer>
      <InRoute path={path}>{children}</InRoute>
    </Outer>
  )
