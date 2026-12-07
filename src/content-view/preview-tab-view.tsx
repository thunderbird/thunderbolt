/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { type RefObject } from 'react'
import type { PreviewPageChange, PreviewTab } from './preview-tabs'
import { useSidebarWebview } from './use-sidebar-webview'

type PreviewTabViewProps = {
  tab: PreviewTab
  active: boolean
  /** Hide even the active tab, e.g. while a dialog covers the preview. */
  hidden: boolean
  containerRef: RefObject<HTMLElement | null>
  onPageChange: (id: string, change: PreviewPageChange) => void
  onOpenInNewTab: (url: string, openerId: string) => void
}

/**
 * One tab's native view over `containerRef`. Every tab keeps its own webview
 * or Gecko session; only the active one is shown.
 */
export const PreviewTabView = ({
  tab,
  active,
  hidden,
  containerRef,
  onPageChange,
  onOpenInNewTab,
}: PreviewTabViewProps) => {
  const { isInitialized } = useSidebarWebview(
    {
      url: tab.url,
      onPageChange: (change) => onPageChange(tab.id, change),
      onOpenInNewTab: (url) => onOpenInNewTab(url, tab.id),
    },
    containerRef,
    hidden || !active,
  )

  if (!active || isInitialized) {
    return null
  }
  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <p className="text-muted-foreground text-sm">
        {tab.url ? <Trans>Loading preview…</Trans> : <Trans>Enter an address above to open a page.</Trans>}
      </p>
    </div>
  )
}
