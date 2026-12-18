/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowLeft, ArrowRight, Maximize2, MousePointer2, PanelTop, PinOff, RotateCw, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { PanelRightRounded } from '@/components/icons/panel-right-rounded'
import { BrowserAddressBar } from '@/content-view/browser-address-bar'
import { BrowserNewTab } from '@/content-view/browser-new-tab'
import { BrowserToolbarButton } from '@/content-view/browser-toolbar-button'
import { BrowserAgentStatus } from '@/browser/browser-agent-status'
import { useAgentControl } from '@/browser/use-agent-control'
import { isFramelessControlsPlatform, isIosPlatform, isTauri, isTauriDesktop } from '@/lib/platform'
import { MobileBrowserChrome, MobileBrowserViewport, usesMobileBrowserChrome } from './mobile-browser'
import { usePageStore } from './page-store'
import { PageSlot } from './page-slot'
import { PageTabStrip } from './page-tab-strip'
import { usePagePanelState } from './use-page-panel-state'
import { DesktopBrowserAddressBar } from './desktop-browser-address-bar'
import { DesktopBrowserPrompt } from './desktop-browser-prompt'
import { RenameSavedPageDialog } from './rename-saved-page-dialog'

/** Chrome and placement only: running documents belong to the app-level permanent hosts. */
export const PagePanel = ({
  onClose,
  hidden = false,
  sessionId,
  mode = 'sidebar',
  onRestore,
  onPicked,
  headerStart,
}: {
  onClose: () => void
  hidden?: boolean
  sessionId?: string
  mode?: 'sidebar' | 'expanded'
  onRestore?: () => void
  onPicked?: () => void
  headerStart?: ReactNode
}) => {
  const { t } = useLingui()
  const state = usePagePanelState({ sessionId, mode, onClose, onRestore, onPicked, hidden })
  const session = state.session
  const agent = useAgentControl(session?.id ?? '')
  const latestDownload = session?.browser.downloads?.at(-1)
  // What a download reports belongs to the page it ended on: the note goes once the tab navigates.
  const downloadIsCurrent = latestDownload?.navigation === session?.browser.navigation
  if (hidden || !session) {
    return null
  }
  const blank = session.page.source.kind === 'url' && session.browser.url === 'about:blank'
  const webFallback =
    (!isTauri() && session.page.source.kind !== 'html' && !blank) ||
    (session.page.source.kind === 'local-app' && !isTauriDesktop())
  const canPick = state.picker.canPick && !webFallback
  // Pinned apps keep their compact header; the touch layout is for pages shown as a browser.
  const mobileChrome = usesMobileBrowserChrome() && session.chrome === 'browser'
  const actions = (
    <>
      <BrowserToolbarButton
        label={state.picker.isPicking ? t`Cancel element selection` : t`Select element on page`}
        aria-pressed={state.picker.isPicking}
        disabled={!canPick}
        onClick={state.picker.toggle}
      >
        <MousePointer2 className="size-4" />
      </BrowserToolbarButton>
      <BrowserToolbarButton
        label={mode === 'expanded' ? t`Restore to sidebar` : t`Expand page`}
        onClick={mode === 'expanded' ? onRestore : state.expand}
      >
        {mode === 'expanded' ? <PanelRightRounded className="size-4" /> : <Maximize2 className="size-4" />}
      </BrowserToolbarButton>
      <BrowserToolbarButton label={t`Close browser`} onClick={state.closePanel}>
        <X className="size-4" />
      </BrowserToolbarButton>
    </>
  )
  return (
    <section
      id={`browser-tab-panel-${session.id}`}
      data-page-panel
      data-browser-tab-panel
      className="flex h-full min-h-0 w-full flex-col bg-background"
      aria-label={t`Browser`}
    >
      <div
        data-page-header
        className="shrink-0"
        style={isFramelessControlsPlatform() ? { paddingRight: 'var(--window-controls-width)' } : undefined}
      >
        {mobileChrome ? (
          <MobileBrowserChrome
            state={state}
            session={session}
            blank={blank}
            canNavigate={session.page.source.kind !== 'html' && !webFallback && isTauri()}
            canPick={canPick}
            agent={agent}
          />
        ) : session.chrome === 'browser' ? (
          <PageTabStrip
            sessions={state.tabs}
            activeId={session.id}
            onSelect={state.select}
            onClose={state.closeTab}
            onCloseAll={state.closeAllTabs}
            onNewTab={state.newTab}
            onPin={(target, chrome) => {
              void state.pinPage(target, chrome)
            }}
            onUnpin={(id) => {
              void state.unpin(id)
            }}
            pinnedPages={state.pinnedPages}
            onRename={state.setRenamingPage}
            actions={actions}
            headerStart={headerStart}
          />
        ) : (
          <div
            data-tauri-drag-region={isTauriDesktop() || undefined}
            className="flex shrink-0 items-center border-b p-2"
          >
            {headerStart}
            <div data-tauri-drag-region={isTauriDesktop() || undefined} className="flex-1 self-stretch" />
            <BrowserToolbarButton
              label={t`Show browser controls`}
              onClick={() => usePageStore.getState().update(session.id, { chrome: 'browser' })}
            >
              <PanelTop className="size-4" />
            </BrowserToolbarButton>
            {state.pinnedIds.has(session.page.id) && (
              <BrowserToolbarButton
                label={t`Unpin`}
                onClick={() => {
                  void state.unpin(session.page.id)
                }}
              >
                <PinOff className="size-4" />
              </BrowserToolbarButton>
            )}
            {actions}
          </div>
        )}
      </div>
      {!mobileChrome &&
        session.chrome === 'browser' &&
        session.page.source.kind !== 'html' &&
        !webFallback &&
        isTauri() && (
          <div data-page-address-row className="flex shrink-0 items-center gap-1 border-b px-2 py-2">
            <BrowserAddressBar
              key={session.id}
              url={blank ? '' : session.browser.url}
              inputRef={state.addressRef}
              disabled={state.busy}
              onNavigate={(url) => state.runNavigation({ type: 'navigate', url })}
              navigation={
                <>
                  <BrowserToolbarButton
                    label={t`Go back`}
                    disabled={!session.browser.canGoBack || state.busy}
                    onClick={() => {
                      void state.runNavigation({ type: 'back' })
                    }}
                  >
                    <ArrowLeft className="size-4" />
                  </BrowserToolbarButton>
                  <BrowserToolbarButton
                    label={t`Go forward`}
                    disabled={!session.browser.canGoForward || state.busy}
                    onClick={() => {
                      void state.runNavigation({ type: 'forward' })
                    }}
                  >
                    <ArrowRight className="size-4" />
                  </BrowserToolbarButton>
                  <BrowserToolbarButton
                    label={session.browser.isLoading ? t`Stop loading` : t`Reload page`}
                    disabled={blank || webFallback || state.busy}
                    onClick={() => {
                      void state.runNavigation({ type: session.browser.isLoading ? 'stop' : 'reload' })
                    }}
                  >
                    {session.browser.isLoading ? <X className="size-4" /> : <RotateCw className="size-4" />}
                  </BrowserToolbarButton>
                </>
              }
            />
          </div>
        )}
      {!mobileChrome && session.chrome === 'browser' && !isTauri() && session.page.source.kind === 'url' && (
        <div data-page-address-row className="flex shrink-0 items-center gap-1 border-b px-2 py-2">
          <DesktopBrowserAddressBar key={session.id} url={blank ? '' : session.browser.url} />
        </div>
      )}
      {!mobileChrome && <BrowserAgentStatus tabId={session.id} />}
      {latestDownload?.saved && downloadIsCurrent && session.presentation !== 'inline' && !state.picker.error && (
        <SavedDownloadNote name={latestDownload.name} />
      )}
      {(session.browser.downloadBlocked || latestDownload?.saved === false) && !state.picker.error && (
        <p role="status" className="shrink-0 border-b px-3 py-2 text-sm text-muted-foreground">
          <Trans>This download couldn't be saved.</Trans>
        </p>
      )}
      {(state.error || session.error || state.picker.error) && (
        <p role="alert" className="shrink-0 border-b px-3 py-2 text-sm text-destructive">
          {state.picker.error ? (
            <Trans>Could not select an element on this page.</Trans>
          ) : state.error ? (
            <Trans>Could not complete this page action. Please try again.</Trans>
          ) : (
            session.error
          )}
        </p>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {blank ? (
          <BrowserNewTab>{isTauri() ? undefined : <DesktopBrowserPrompt />}</BrowserNewTab>
        ) : webFallback ? (
          session.page.source.kind === 'url' ? (
            <BrowserNewTab>
              <DesktopBrowserPrompt externalUrl={session.browser.url} />
            </BrowserNewTab>
          ) : (
            <div className="m-auto max-w-sm space-y-4 p-6 text-center text-sm text-muted-foreground">
              <p>
                <Trans>This local app is available in the desktop app on the computer where it was created.</Trans>
              </p>
            </div>
          )
        ) : mobileChrome ? (
          <MobileBrowserViewport
            session={session}
            mode={mode}
            picking={state.picker.isPicking}
            agent={agent}
            onCancelPick={state.picker.toggle}
          />
        ) : (
          <PageSlot sessionId={session.id} mode={mode} />
        )}
      </div>
      {state.renamingPage && (
        <RenameSavedPageDialog page={state.renamingPage} onClose={() => state.setRenamingPage(null)} />
      )}
    </section>
  )
}

/** Where a download from this tab went. The browser view covers the app's notice card, so the panel says it itself. */
const SavedDownloadNote = ({ name }: { name: string }) => (
  <p role="status" className="shrink-0 truncate border-b px-3 py-2 text-sm text-muted-foreground">
    {isIosPlatform() ? <Trans>Saved {name} to the Files app.</Trans> : <Trans>Saved {name} to Downloads.</Trans>}
  </p>
)
