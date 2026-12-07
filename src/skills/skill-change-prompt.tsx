/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useId } from 'react'
import { Trans } from '@lingui/react/macro'
import { ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useContentView } from '@/content-view/context'
import type { PendingSkillChange, SkillChange } from './skill-change'

/** The question a skill change puts to the user, e.g. "Delete the skill /notes?". */
const SkillChangeHeading = ({ change }: { change: SkillChange }) => {
  switch (change.kind) {
    case 'create':
      return <Trans>Create the skill /{change.name}?</Trans>
    case 'update':
      return change.rename ? (
        <Trans>
          Rename the skill /{change.name} to /{change.rename.to}?
        </Trans>
      ) : (
        <Trans>Update the skill /{change.name}?</Trans>
      )
    case 'delete':
      return <Trans>Delete the skill /{change.name}?</Trans>
  }
}

type SkillChangePromptProps = {
  pending: PendingSkillChange
}

/**
 * Card for a skill edit the agent proposed. It sits above the composer like the other approval prompts and opens the
 * proposal in the side panel, the form Settings uses, where the full text is shown and confirmed. The card stays so
 * the panel can be reopened with Review after it is closed, and so the change can be cancelled from here.
 * Nothing is stored until the panel's Create, Save or Delete is pressed.
 */
export const SkillChangePrompt = ({ pending }: SkillChangePromptProps) => {
  const headingId = useId()
  const { showSkillChange, closeSkillChange, state } = useContentView()
  const panelOpen = state.type === 'skill-change' && state.data.pending === pending

  // The review lives as long as this card: it opens when the card appears (including on returning to the chat) and
  // goes when the change is answered or the chat is left.
  useEffect(() => {
    showSkillChange(pending)
    return () => closeSkillChange(pending)
  }, [pending, showSkillChange, closeSkillChange])

  return (
    <div
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 my-2"
      role="dialog"
      aria-labelledby={headingId}
    >
      <div className="flex items-start gap-3">
        <ShieldAlert className="size-[var(--icon-size-sm)] text-warning mt-0.5 shrink-0" />
        <p id={headingId} className="text-[length:var(--font-size-body)] font-medium">
          <SkillChangeHeading change={pending.change} />
        </p>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={() => pending.decide('denied')}>
          <Trans>Cancel</Trans>
        </Button>
        {!panelOpen && (
          <Button onClick={() => showSkillChange(pending)}>
            <Trans>Review</Trans>
          </Button>
        )}
      </div>
    </div>
  )
}
