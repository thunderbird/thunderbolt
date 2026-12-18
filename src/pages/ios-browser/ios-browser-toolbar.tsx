/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Ellipsis,
  MousePointer2,
  Pencil,
  Pin,
  PinOff,
  RotateCw,
  X,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { canPinPage } from '../page-display'
import type { PageSession } from '../page-store'
import type { PagePanelState } from '../use-page-panel-state'
import { IosAgentBar } from './ios-agent-bar'
import { IosChromeButton } from './ios-chrome-button'
import { IosSelectElementBar } from './ios-select-element-bar'
import type { AgentBrowsing } from './use-agent-browsing'

/**
 * Back, forward, reload, select an element and the page's menu, in one capsule at the foot of the screen.
 * Picking an element swaps the capsule for the picker's own bar, so the one thing to do is cancel it; an agent driving
 * the page swaps it for the agent's bar.
 */
export const IosBrowserToolbar = ({
  session,
  state,
  blank,
  canPick,
  agent,
}: {
  session: PageSession
  state: PagePanelState
  blank: boolean
  canPick: boolean
  agent: AgentBrowsing
}) => {
  const { t } = useLingui()
  const pinned = state.pinnedPages.find((page) => page.id === session.page.id)
  const pinnable = canPinPage(session)
  const { isLoading, canGoBack, canGoForward } = session.browser
  return (
    <div data-ios-browser-toolbar className="shrink-0 px-4 pt-2 pb-[max(1rem,var(--safe-area-bottom-padding,0px))]">
      <div className="mx-auto max-w-md">
        {state.picker.isPicking ? (
          <IosSelectElementBar onCancel={state.picker.toggle} />
        ) : agent.driving || agent.paused ? (
          <IosAgentBar session={session} agent={agent} />
        ) : (
          <div
            role="toolbar"
            aria-label={t`Browser controls`}
            className="flex items-center justify-between rounded-full border bg-background px-3 py-1 shadow-md"
          >
            <IosChromeButton
              label={t`Go back`}
              disabled={!canGoBack || state.busy}
              onClick={() => {
                void state.runNavigation({ type: 'back' })
              }}
            >
              <ArrowLeft className="size-5" />
            </IosChromeButton>
            <IosChromeButton
              label={t`Go forward`}
              disabled={!canGoForward || state.busy}
              onClick={() => {
                void state.runNavigation({ type: 'forward' })
              }}
            >
              <ArrowRight className="size-5" />
            </IosChromeButton>
            <IosChromeButton
              label={isLoading ? t`Stop loading` : t`Reload page`}
              disabled={blank || state.busy}
              onClick={() => {
                void state.runNavigation({ type: isLoading ? 'stop' : 'reload' })
              }}
            >
              {isLoading ? <X className="size-5" /> : <RotateCw className="size-5" />}
            </IosChromeButton>
            <IosChromeButton label={t`Select element on page`} disabled={!canPick} onClick={state.picker.toggle}>
              <MousePointer2 className="size-5" />
            </IosChromeButton>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IosChromeButton label={t`More`}>
                  <Ellipsis className="size-5" />
                </IosChromeButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end">
                <DropdownMenuItem
                  disabled={!pinnable}
                  onSelect={() => {
                    void state.pinPage(session, 'browser')
                  }}
                >
                  <Pin />
                  <Trans>Pin</Trans>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!pinnable}
                  onSelect={() => {
                    void state.pinPage(session, 'app')
                  }}
                >
                  <AppWindow />
                  <Trans>Pin as app</Trans>
                </DropdownMenuItem>
                {pinned && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => state.setRenamingPage(pinned)}>
                      <Pencil />
                      <Trans>Rename</Trans>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        void state.unpin(session.page.id)
                      }}
                    >
                      <PinOff />
                      <Trans>Unpin</Trans>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
    </div>
  )
}
