/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { MessageCircleDashed } from 'lucide-react'
import type { ReactNode } from 'react'

import { cn } from '@/lib/utils'

/**
 * How an incognito session sets itself apart, following Claude: the session
 * becomes an inset card on an inverted surround (light in dark mode, dark in
 * light mode) under an "Incognito session" strip, so the card's edge sits clear
 * of the controls inside it. Shared by the Storybook screen and the in-app
 * prototype so both show the same treatment.
 *
 * Every part eases on one curve (the app's first-send curve) so going in and
 * coming out read as one deliberate motion: the surround fills in, the strip
 * grows from nothing, the pane's corners round off. Going in waits a beat so
 * the sidebar has started leaving first.
 */
const motion = 'duration-[400ms] ease-[cubic-bezier(0.2,0.9,0.1,1)] motion-reduce:transition-none'

/** The composer's outline while incognito, echoing Claude's dashed input. */
export const incognitoComposerClass =
  'border-dashed border-muted-foreground/50 focus-within:border-muted-foreground/80 shadow-none'

type IncognitoFrameProps = {
  active: boolean
  /**
   * Show the "Incognito session" strip above the pane on its solid surround.
   * Without it the pane gets a dashed outline instead, echoing the dashed
   * composer and incognito icons, and the session is named elsewhere (a badge).
   */
  strip?: boolean
  /** An action at the end of the strip, such as saving the session. */
  action?: ReactNode
  /** Layout classes for the outer pane; they apply in every state. */
  className?: string
  children: ReactNode
}

/**
 * Wraps a chat pane. The element tree is identical in and out of incognito, so
 * turning it on never remounts the chat inside and every change can animate.
 */
export const IncognitoFrame = ({ active, strip = true, action, className, children }: IncognitoFrameProps) => {
  const showStrip = active && strip
  return (
    <div
      className={cn(
        'flex flex-col transition-[background-color,padding,border-radius]',
        motion,
        className,
        // Rounded so the app surface shows at the corners, wherever the frame meets a window edge or a side panel.
        !active && 'rounded-none bg-foreground/0 px-0 pb-0',
        showStrip && 'rounded-2xl bg-foreground px-1.5 pb-1.5 text-background delay-100',
        // The dashed outline needs no surround, only room on every side so it clears the window edges.
        active && !strip && 'rounded-2xl bg-foreground/0 p-1.5 delay-100',
      )}
    >
      {/* Grows from zero height: a grid row animates where `height: auto` can't. */}
      <div
        aria-hidden={!showStrip}
        inert={!showStrip}
        className={cn(
          'grid transition-[grid-template-rows,opacity]',
          motion,
          showStrip ? 'grid-rows-[1fr] opacity-100 delay-100' : 'grid-rows-[0fr] opacity-0',
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="flex h-10 items-center gap-2 pl-2.5 pr-1 text-[length:var(--font-size-sm)] font-medium">
            <MessageCircleDashed aria-hidden="true" className="size-4" />
            <span className="flex-1 truncate">
              <Trans>Incognito session</Trans>
            </span>
            {action}
          </div>
        </div>
      </div>
      <div
        className={cn(
          // The pane keeps its own background in both states so only the frame
          // around it fades; dropping it would flash the frame colour through.
          'relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground transition-[border-radius,outline-color]',
          motion,
          // One tier below the frame's corner, so the two curves stay concentric across its 6px band.
          active ? 'rounded-xl delay-100' : 'rounded-none',
          // An outline rather than a border: it takes no space, so the chat never shifts as it fades in, and it
          // sits outside the pane so nothing inside can paint over it.
          active && !strip ? 'outline-2 outline-dashed outline-muted-foreground/50' : 'outline-transparent',
        )}
      >
        {children}
      </div>
    </div>
  )
}
