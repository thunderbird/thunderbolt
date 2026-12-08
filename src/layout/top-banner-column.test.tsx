/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MemoryDefaultNoticeContext } from '@/components/memory-default-notice/memory-default-notice-provider'
import {
  RecoveryContinuityContext,
  type RecoveryContinuityContextValue,
} from '@/components/recovery-continuity/recovery-continuity-provider'
import { useMobileForegroundPortalTarget } from '@/components/ui/mobile-foreground-portal'
import { SidebarProvider } from '@/components/ui/sidebar'
import { cleanup, render, screen } from '@testing-library/react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { TopBannerColumn } from './top-banner-column'

const recoveryContext = (status: RecoveryContinuityContextValue['status']): RecoveryContinuityContextValue => ({
  status,
  phraseUpdateRequired: false,
  passkey: 'none',
  notice: 'none',
  deviceTrusted: true,
  passkeyMigration: { busy: false, errorMessage: null },
  start: async () => {},
  startPasskeyMigration: async () => {},
  dismissNotice: () => {},
})

const renderColumn = (
  { recovery = false, memory = false }: { recovery?: boolean; memory?: boolean },
  children: ReactNode = <p data-testid="column-content" />,
) =>
  render(
    <MemoryRouter>
      <SidebarProvider>
        <RecoveryContinuityContext.Provider value={recoveryContext(recovery ? 'warning' : 'hidden')}>
          <MemoryDefaultNoticeContext.Provider
            value={{ isOpen: memory, dismiss: async () => {}, openSettings: async () => {} }}
          >
            <TopBannerColumn>{children}</TopBannerColumn>
          </MemoryDefaultNoticeContext.Provider>
        </RecoveryContinuityContext.Provider>
      </SidebarProvider>
    </MemoryRouter>,
  )

const column = () => screen.getByTestId('column-content').parentElement!
const securityBanner = () => screen.queryByRole('region', { name: 'Security notice' })
const memoryBanner = () => screen.queryByRole('region', { name: 'Memory notice' })

// Mobile page titles and the search button are `fixed` and portaled: they
// must land in the column, which contains them below the banners.
const PortaledChrome = () => {
  const target = useMobileForegroundPortalTarget()
  return target ? createPortal(<span data-testid="portaled-chrome" />, target) : null
}

describe('TopBannerColumn', () => {
  afterEach(cleanup)

  it.each([
    ['the recovery banner', { recovery: true }],
    ['the memory banner', { memory: true }],
  ])('moves the header below %s while it shows', (_, banners) => {
    renderColumn(banners)
    expect(column().style.getPropertyValue('--header-safe-area-top')).toBe('0px')
  })

  it('contains portaled page chrome below the banner while it shows', () => {
    renderColumn(
      { recovery: true },
      <>
        <p data-testid="column-content" />
        <PortaledChrome />
      </>,
    )
    expect(column().contains(screen.getByTestId('portaled-chrome'))).toBe(true)
    expect(column().className).toContain('max-md:[contain:layout]')
  })

  it('adds no containment and leaves the header variables alone without a banner', () => {
    renderColumn({})
    expect(securityBanner()).toBeNull()
    expect(memoryBanner()).toBeNull()
    expect(column().className).not.toContain('contain')
    expect(column().style.getPropertyValue('--header-safe-area-top')).toBe('')
  })

  it('stacks the memory banner under the recovery banner, which alone clears the top safe area', () => {
    renderColumn({ recovery: true, memory: true })
    const [first, second] = screen.getAllByRole('region')
    expect(first).toBe(securityBanner()!)
    expect(second).toBe(memoryBanner()!)
    expect(first.style.paddingTop).toBe('calc(var(--header-safe-area-top) + 0.5rem)')
    expect(second.style.paddingTop).toBe('0.5rem')
  })

  it('lets the memory banner clear the top safe area when it shows alone', () => {
    renderColumn({ memory: true })
    expect(memoryBanner()!.style.paddingTop).toBe('calc(var(--header-safe-area-top) + 0.5rem)')
  })
})
