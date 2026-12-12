/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { isTauri } from '@/lib/platform'
import { trackEvent } from '@/lib/posthog'
import { isSafeUrl } from '@/lib/url-utils'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Check, Copy, ExternalLink } from 'lucide-react'
import { useRef } from 'react'
import { useContentView } from './context'
import { ContentViewHeader } from './header'
import { PreviewAddressBar } from './preview-address-bar'
import { PreviewLoadProgress } from './preview-load-progress'
import { PreviewNavigationButtons } from './preview-navigation-buttons'
import { PreviewTabStrip } from './preview-tab-strip'
import { type PreviewTabHandle, PreviewTabView } from './preview-tab-view'
import type { PreviewNavigation, PreviewTabs } from './preview-tabs'
import { useCoveredByModal } from './use-covered-by-modal'
import { previewReportsNavigation } from './use-sidebar-webview'

type SidebarWebviewProps = {
  tabs: PreviewTabs
  onClose?: () => void
  hidden?: boolean
}

/**
 * The preview's in-app browser: a tab strip, the active tab's address, and
 * each tab's native view filling the content area. The views track the
 * area's size and position, and hide while a dialog covers the panel.
 */
export const SidebarWebview = ({ tabs, onClose, hidden = false }: SidebarWebviewProps) => {
  const { t } = useLingui()
  const {
    showPreview,
    openPreviewTabInBackground,
    selectPreviewTab,
    closePreviewTab,
    updatePreviewTab,
    enterPreviewAddress,
  } = useContentView()
  const panelRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const activeTabViewRef = useRef<PreviewTabHandle>(null)
  const coveredByModal = useCoveredByModal(panelRef)
  const { copy, isCopied } = useCopyToClipboard()
  const activeTab = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
  const activeUrl = activeTab?.url ?? ''

  const handleClose = () => {
    trackEvent('preview_close')
    onClose?.()
  }

  const handleCopyUrl = async () => {
    if (!activeUrl) {
      return
    }
    await copy(activeUrl)
    trackEvent('preview_copy_url')
  }

  const handleNavigate = (action: PreviewNavigation) => activeTabViewRef.current?.navigate?.(action)

  const handleOpenExternal = async () => {
    if (!isSafeUrl(activeUrl)) {
      return
    }
    trackEvent('preview_open_external')
    await openUrl(activeUrl)
  }

  if (!isTauri()) {
    return (
      <div className="flex flex-col h-full">
        <ContentViewHeader title={t`Preview`} onClose={() => onClose?.()} />
        <div className="flex-1 flex items-center justify-center p-4 text-center">
          <p className="text-muted-foreground text-sm">
            <Trans>Preview webview is only available in the desktop app</Trans>
          </p>
        </div>
      </div>
    )
  }

  return (
    <div ref={panelRef} className="flex flex-col h-full w-full">
      <ContentViewHeader
        title={activeUrl}
        titleSlot={
          <PreviewTabStrip
            tabs={tabs}
            onSelect={selectPreviewTab}
            onClose={closePreviewTab}
            onNew={() => showPreview('')}
          />
        }
        onClose={handleClose}
        className="z-10 md:bg-background"
        actions={
          <>
            <Button
              onClick={handleCopyUrl}
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-full"
              title={t`Copy URL`}
            >
              {isCopied ? <Check className="size-4 animate-[fadeOut_2s_ease-in-out]" /> : <Copy className="size-4" />}
            </Button>
            <Button
              onClick={handleOpenExternal}
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-full"
              title={t`Open in browser`}
            >
              <ExternalLink className="size-4" />
            </Button>
          </>
        }
      />
      {activeTab && (
        <div className="relative flex items-center gap-1 border-b border-border px-2 py-1.5 md:bg-background">
          {previewReportsNavigation && <PreviewNavigationButtons tab={activeTab} onNavigate={handleNavigate} />}
          <PreviewAddressBar
            key={activeTab.id}
            url={activeUrl}
            autoFocus={!activeUrl}
            security={activeTab.security}
            onNavigate={(url) => enterPreviewAddress(activeTab.id, url)}
          />
          {activeTab.loading && <PreviewLoadProgress progress={activeTab.progress} />}
        </div>
      )}

      {/* Each tab's native view covers this area. */}
      <div ref={contentRef} className="flex-1 w-full bg-background relative">
        {tabs.tabs.map((tab) => (
          <PreviewTabView
            key={tab.id}
            tab={tab}
            ref={tab.id === tabs.activeTabId ? activeTabViewRef : undefined}
            active={tab.id === tabs.activeTabId}
            hidden={hidden || coveredByModal}
            containerRef={contentRef}
            onPageChange={updatePreviewTab}
            onOpenInNewTab={openPreviewTabInBackground}
          />
        ))}
      </div>
    </div>
  )
}
