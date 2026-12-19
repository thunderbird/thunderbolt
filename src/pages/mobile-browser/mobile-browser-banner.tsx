/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { MousePointer2, Square } from 'lucide-react'
import type { ReactNode } from 'react'
import type { AgentControl } from '@/browser/use-agent-control'

export type MobileBrowserBannerKind = 'select' | 'agent' | 'paused'

/**
 * What the floating banner says. Picking wins over the agent: the page refuses agent actions while a pick is open,
 * so the user's own gesture is the one in progress.
 */
export const mobileBrowserBannerKind = (picking: boolean, agent: AgentControl): MobileBrowserBannerKind | null => {
  if (picking) {
    return 'select'
  }
  if (agent === 'working') {
    return 'agent'
  }
  return agent === 'paused' ? 'paused' : null
}

const textButtonClass =
  'shrink-0 cursor-pointer rounded-lg px-2 py-2 text-[length:var(--font-size-sm)] font-medium text-agent outline-none focus-visible:ring-2 focus-visible:ring-ring'

const Banner = ({
  icon,
  title,
  detail,
  children,
}: {
  icon: ReactNode
  title: ReactNode
  detail?: string
  children: ReactNode
}) => (
  // A row of the page's column, not an overlay: the page slot gives up this space, so the native view is resized and
  // the document's own viewport ends above the card, leaving its last lines and bottom-fixed buttons reachable.
  <div data-mobile-browser-banner className="shrink-0 bg-background px-3 pb-[var(--modal-footer-inset)] pt-3">
    <div
      role="status"
      className="flex items-center gap-3 rounded-2xl border border-agent/20 bg-agent/10 py-2 pl-3 pr-2 text-foreground shadow-lg"
    >
      {icon}
      <div className="min-w-0 flex-1">
        <p className="truncate text-[length:var(--font-size-sm)] font-semibold leading-tight">{title}</p>
        {detail && (
          <p className="truncate text-[length:var(--font-size-xs)] leading-tight text-muted-foreground">{detail}</p>
        )}
      </div>
      {children}
    </div>
  </div>
)

type MobileBrowserBannerProps =
  | { kind: 'select'; onCancel: () => void }
  | {
      kind: 'agent'
      /** What the agent has open, since it reports no step of its own. */ detail: string
      onTakeOver: () => void
      onStop: () => void
    }
  | { kind: 'paused'; onResume: () => void }

/** The card under the page while the user is picking an element or the agent is browsing. */
export const MobileBrowserBanner = (props: MobileBrowserBannerProps) => {
  const { t } = useLingui()
  if (props.kind === 'select') {
    return (
      <Banner
        icon={
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-agent text-agent-foreground">
            <MousePointer2 aria-hidden="true" className="size-4" />
          </span>
        }
        title={<Trans>Select an element</Trans>}
        detail={t`Tap to add it to the chat`}
      >
        <button type="button" className={textButtonClass} onClick={props.onCancel}>
          <Trans>Cancel</Trans>
        </button>
      </Banner>
    )
  }
  if (props.kind === 'paused') {
    return (
      <Banner icon={<ActivityDot paused />} title={<Trans>Browser control paused</Trans>}>
        <button type="button" className={textButtonClass} onClick={props.onResume}>
          <Trans>Resume</Trans>
        </button>
      </Banner>
    )
  }
  return (
    <Banner icon={<ActivityDot />} title={<Trans>Agent is browsing</Trans>} detail={props.detail}>
      <button type="button" className={textButtonClass} onClick={props.onTakeOver}>
        <Trans>Take over</Trans>
      </button>
      <button
        type="button"
        aria-label={t`Stop agent`}
        title={t`Stop agent`}
        className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl bg-agent text-agent-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={props.onStop}
      >
        <Square aria-hidden="true" className="size-4 fill-current" />
      </button>
    </Banner>
  )
}

/** A live dot while the agent works, hollow while it is paused. */
const ActivityDot = ({ paused = false }: { paused?: boolean }) => (
  <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center rounded-full border-2 border-agent/40">
    <span
      className={
        paused ? 'size-2 rounded-full border border-agent' : 'size-2 rounded-full bg-agent motion-safe:animate-pulse'
      }
    />
  </span>
)
