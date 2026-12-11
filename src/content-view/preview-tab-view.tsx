/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { type Ref, type RefObject, useImperativeHandle } from 'react'
import { PreviewLoadErrorNotice } from './preview-load-error-notice'
import type { PreviewNavigation, PreviewNewTabRequest, PreviewPageChange, PreviewTab } from './preview-tabs'
import { useSidebarWebview } from './use-sidebar-webview'

/** What the toolbar can do to a tab's page. `navigate` is missing where the engine can't (a Tauri webview). */
export type PreviewTabHandle = { navigate?: (action: PreviewNavigation) => Promise<void> }

type PreviewTabViewProps = {
  tab: PreviewTab
  active: boolean
  /** Hide even the active tab, e.g. while a dialog covers the preview. */
  hidden: boolean
  containerRef: RefObject<HTMLElement | null>
  onPageChange: (id: string, change: PreviewPageChange) => void
  onOpenInNewTab: (request: PreviewNewTabRequest) => void
  ref?: Ref<PreviewTabHandle>
}

/**
 * One tab's native view over `containerRef`. Every tab keeps its own webview
 * or Gecko session; only the active one is shown. A page that didn't load is
 * replaced by the reason, so the native view hides under it.
 */
export const PreviewTabView = ({
  tab,
  active,
  hidden,
  containerRef,
  onPageChange,
  onOpenInNewTab,
  ref,
}: PreviewTabViewProps) => {
  const { isInitialized, navigate } = useSidebarWebview(
    {
      url: tab.url,
      loadRequest: tab.loadRequest,
      onPageChange: (change) => onPageChange(tab.id, change),
      onOpenInNewTab: (url, openerSession) => onOpenInNewTab({ url, openerId: tab.id, openerSession }),
      openerSession: tab.openerSession,
    },
    containerRef,
    hidden || !active || Boolean(tab.loadError),
  )
  useImperativeHandle(ref, () => ({ navigate }), [navigate])

  if (!active) {
    return null
  }
  if (tab.loadError) {
    return <PreviewLoadErrorNotice error={tab.loadError} onRetry={() => navigate?.('reload')} />
  }
  if (isInitialized) {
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
