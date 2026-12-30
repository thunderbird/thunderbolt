/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'

import { HapticsProvider } from '@/hooks/use-haptics'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { SidebarProvider, useSidebar } from './sidebar'

const wrapper = ({ children }: { children: ReactNode }) => (
  <HapticsProvider>
    <SidebarProvider>{children}</SidebarProvider>
  </HapticsProvider>
)

describe('SidebarProvider closeMobileSidebar', () => {
  beforeEach(forceMobileViewport)
  afterEach(restoreViewport)

  it('keeps one identity while the mobile drawer opens and closes', () => {
    const { result } = renderHook(() => useSidebar(), { wrapper })
    const initial = result.current.closeMobileSidebar

    act(() => result.current.setOpenMobile(true))
    expect(result.current.openMobile).toBe(true)
    expect(result.current.closeMobileSidebar).toBe(initial)
  })

  it('closes a drawer opened after the caller took its copy', () => {
    const { result } = renderHook(() => useSidebar(), { wrapper })
    // Taken while the drawer was closed, as an effect set up before it opened would.
    const closeMobileSidebar = result.current.closeMobileSidebar

    act(() => result.current.setOpenMobile(true))
    act(() => {
      void closeMobileSidebar()
    })

    expect(result.current.openMobile).toBe(false)
  })

  it('resolves at once when the drawer is already closed', async () => {
    const { result } = renderHook(() => useSidebar(), { wrapper })
    await expect(result.current.closeMobileSidebar()).resolves.toBeUndefined()
  })
})
