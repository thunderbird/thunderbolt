/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { CloudUploadStatus, useCloudUploadPending } from './cloud-upload-status'
import { MemoryDefaultNotice, useMemoryDefaultNotice } from '@/components/memory-default-notice'
import { RecoveryContinuityBanner, useRecoveryContinuityBannerShows } from '@/components/recovery-continuity'
import { MobileForegroundPortalProvider } from '@/components/ui/mobile-foreground-portal'
import { cn } from '@/lib/utils'
import type { CSSProperties, ReactNode } from 'react'

/**
 * Header geometry for the column below a shown banner. The banner already
 * covers the top safe area, so the floating header must not pad for it again.
 * The derived variables are computed on `:root`, so each one is redefined here.
 */
const bannerColumnOverrides = {
  '--header-safe-area-top': '0px',
  '--header-inset': 'var(--touch-height-xl)',
  '--header-control-top': 'var(--modal-control-inset)',
  '--modal-top-inset': 'calc(var(--modal-control-inset) + var(--touch-height-lg))',
} as CSSProperties

/**
 * The content column with the top banners above it, the recovery banner first. While any banner shows, the column
 * below redefines the header geometry so nothing pads twice for the top safe area. On mobile it also contains `fixed`
 * descendants, and hosts the portal for page titles and the search button, so that chrome sits below the banners
 * instead of under them. With no banner, nothing changes. The portal is always mounted so the page doesn't remount
 * when a banner comes or goes.
 */
export const TopBannerColumn = ({ children }: { children: ReactNode }) => {
  const recoveryShows = useRecoveryContinuityBannerShows()
  const memoryShows = useMemoryDefaultNotice().isOpen
  const pending = useCloudUploadPending()
  const shows = recoveryShows || memoryShows || pending
  return (
    <>
      <RecoveryContinuityBanner />
      <MemoryDefaultNotice stacked={recoveryShows} />
      {pending && <CloudUploadStatus stacked={recoveryShows || memoryShows} />}
      <div
        className={cn('relative flex min-h-0 flex-1 flex-col', shows && 'max-md:[contain:layout]')}
        style={shows ? bannerColumnOverrides : undefined}
      >
        <MobileForegroundPortalProvider>{children}</MobileForegroundPortalProvider>
      </div>
    </>
  )
}
