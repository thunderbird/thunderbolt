/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Pause, Square } from 'lucide-react'
import { browserController } from '@/browser/browser-controller'
import { useChatStore } from '@/chats/chat-store'
import { Button } from '@/components/ui/button'
import type { PageSession } from '../page-store'
import { IosChromeButton } from './ios-chrome-button'
import type { AgentBrowsing } from './use-agent-browsing'

/** End the reply the agent is writing in the chat the user is looking at; its page control ends with it. */
const stopAgentReply = () => {
  const { currentSessionId, sessions } = useChatStore.getState()
  void sessions.get(currentSessionId ?? '')?.chatInstance.stop()
}

/**
 * Replaces the toolbar while an agent drives the page, or after the user has taken over. Taking over pauses the
 * agent's page control and leaves its reply running; stopping ends the reply.
 */
export const IosAgentBar = ({ session, agent }: { session: PageSession; agent: AgentBrowsing }) => {
  const { t } = useLingui()
  if (agent.paused) {
    return (
      <div role="status" className="flex items-center gap-3 rounded-full border bg-background p-2 pr-3 shadow-md">
        <span
          aria-hidden="true"
          className="grid size-11 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"
        >
          <Pause className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[length:var(--font-size-sm)] font-medium">
            <Trans>You have control</Trans>
          </p>
          <p className="truncate text-[length:var(--font-size-xs)] text-muted-foreground">
            <Trans>The agent is paused</Trans>
          </p>
        </div>
        <Button variant="secondary" className="rounded-full" onClick={browserController.resume}>
          <Trans>Resume</Trans>
        </Button>
      </div>
    )
  }
  const label = session.browser.title || URL.parse(session.browser.url)?.host || ''
  const status =
    agent.activity === 'opening'
      ? t`Opening ${label}`
      : agent.activity === 'reading'
        ? t`Reading ${label}`
        : agent.activity === 'navigating'
          ? t`Navigating ${label}`
          : t`Working on ${label}`
  return (
    <div role="status" className="flex items-center gap-3 rounded-full border bg-background py-2 pr-2 pl-4 shadow-md">
      <span aria-hidden="true" className="size-2.5 shrink-0 animate-pulse rounded-full bg-brand" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[length:var(--font-size-sm)] font-medium">
          <Trans>Agent is browsing</Trans>
        </p>
        <p className="truncate text-[length:var(--font-size-xs)] text-muted-foreground">{status}</p>
      </div>
      <Button variant="secondary" className="rounded-full" onClick={browserController.stop}>
        <Trans>Take over</Trans>
      </Button>
      <IosChromeButton
        label={t`Stop the agent`}
        className="bg-foreground text-background hover:bg-foreground/90 hover:text-background"
        onClick={stopAgentReply}
      >
        <Square className="size-4 fill-current" />
      </IosChromeButton>
    </div>
  )
}
