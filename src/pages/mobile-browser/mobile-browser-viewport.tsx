/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { PagePresentation } from '@shared/page-protocol'
import { browserController } from '@/browser/browser-controller'
import { useAgentChatId, useAgentStep, type AgentControl } from '@/browser/use-agent-control'
import { useChatStore } from '@/chats/chat-store'
import { cn } from '@/lib/utils'
import { PageSlot } from '../page-slot'
import type { PageSession } from '../page-store'
import { agentFrameClass } from './agent-frame'
import { MobileBrowserBanner, mobileBrowserBannerKind } from './mobile-browser-banner'
import { pageHost } from './page-label'
import { useAgentStepText } from './use-agent-step-text'

type MobileBrowserViewportProps = {
  session: PageSession
  mode: PagePresentation
  picking: boolean
  agent: AgentControl
  onCancelPick: () => void
}

/**
 * The page's space on Android: the slot the native view fills, ringed while the agent drives it, with the banner that
 * says what is going on in the row beneath it.
 */
export const MobileBrowserViewport = ({ session, mode, picking, agent, onCancelPick }: MobileBrowserViewportProps) => {
  const agentChatId = useAgentChatId(session.id)
  const kind = mobileBrowserBannerKind(picking, agent)
  const stepText = useAgentStepText(useAgentStep(session.id))
  return (
    <>
      {/* The native view draws over the DOM, so the ring is padding around the slot rather than a border on top of it. */}
      <div className={cn('flex min-h-0 flex-1 flex-col', kind === 'agent' && agentFrameClass)}>
        <PageSlot sessionId={session.id} mode={mode} />
      </div>
      {kind === 'select' && <MobileBrowserBanner kind="select" onCancel={onCancelPick} />}
      {kind === 'agent' && (
        <MobileBrowserBanner
          kind="agent"
          detail={stepText ?? (session.browser.title || pageHost(session) || '')}
          onTakeOver={browserController.stop}
          // Stopping the reply ends the agent's turn, which releases the tab; taking over only pauses page control. The
          // turn's own chat is stopped, not the one on screen, which may have changed since the agent started browsing.
          onStop={() =>
            void useChatStore
              .getState()
              .sessions.get(agentChatId ?? '')
              ?.chatInstance.stop()
          }
        />
      )}
      {kind === 'paused' && <MobileBrowserBanner kind="paused" onResume={browserController.resume} />}
    </>
  )
}
