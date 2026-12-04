/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useId, useState } from 'react'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { PendingSkillChange, SkillChange } from './skill-change'
import { SkillForm, type SkillFormValues } from './skill-form'

type SkillChangePromptProps = {
  pending: PendingSkillChange
}

const ChangeHeading = ({ change }: { change: SkillChange }) => {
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

/** The proposal as the form shows it: for an update, the skill as it would be saved; for a delete, as it is saved. */
const proposedValues = (change: SkillChange): SkillFormValues => {
  if (change.kind === 'update') {
    return { name: change.rename?.to ?? change.name, ...change.after }
  }
  const { name, label, description, instruction } = change
  return { name, label, description, instruction }
}

/**
 * The proposal in the same form Settings uses to add and edit a skill. Approve and Deny stand in for Save and Cancel.
 * A create is editable at once, so the user can fix a word or a slug before the agent's text is stored; a slug that is
 * taken is reported beside the field rather than after approving. A delete is the form read-only. An update starts
 * read-only with the changed fields shown as word diffs, and Edit unlocks it.
 */
const ProposalForm = ({ pending }: { pending: PendingSkillChange }) => {
  const { t } = useLingui()
  const { change, decide, validate } = pending
  const [slugError, setSlugError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const readOnly = change.kind === 'delete' || (change.kind === 'update' && !editing)

  const handleSubmit = async (edited: SkillFormValues) => {
    if (readOnly) {
      decide('approved')
      return
    }
    const message = await validate?.(edited)
    if (message) {
      setSlugError(message)
      return
    }
    decide('approved', edited)
  }

  return (
    <SkillForm
      inline
      allowUnchanged
      readOnly={readOnly}
      diffFrom={change.kind === 'update' ? { name: change.name, ...change.before } : undefined}
      footerExtra={
        change.kind === 'update' && readOnly ? (
          <Button variant="outline" onClick={() => setEditing(true)}>
            <Trans>Edit</Trans>
          </Button>
        ) : undefined
      }
      mode={change.kind === 'create' ? 'create' : 'edit'}
      initialValues={proposedValues(change)}
      onCancel={() => decide('denied')}
      onSubmit={handleSubmit}
      onSlugChange={() => setSlugError(null)}
      slugError={slugError}
      labels={{ cancel: t`Deny`, submit: t`Approve`, submitting: t`Approving…` }}
    />
  )
}

/**
 * Confirmation card for a skill edit the agent proposed. It sits above the
 * composer like the other approval prompts, and shows the full text being
 * written so the user decides on what will be saved, not on the agent's
 * description of it. Nothing is stored until Approve is pressed.
 */
export const SkillChangePrompt = ({ pending }: SkillChangePromptProps) => {
  const { change } = pending
  const headingId = useId()
  const renameDependents = change.kind === 'update' ? (change.rename?.dependents ?? []) : []
  const dependentList = renameDependents.map((name) => `/${name}`).join(', ')

  return (
    <div
      className="flex max-h-[60dvh] flex-col rounded-xl border border-border bg-card p-4 my-2"
      role="dialog"
      aria-labelledby={headingId}
    >
      <div className="flex items-start gap-3">
        <ShieldAlert className="size-[var(--icon-size-sm)] text-warning mt-0.5 shrink-0" />
        <p id={headingId} className="text-[length:var(--font-size-body)] font-medium">
          <ChangeHeading change={change} />
        </p>
      </div>

      {/* The whole text being approved stays reachable on a short screen: this region scrolls, the buttons stick below. */}
      <div className="mt-2 min-h-0 flex-1 space-y-2 overflow-y-auto [&_[data-slot=form-footer]]:sticky [&_[data-slot=form-footer]]:bottom-0 [&_[data-slot=form-footer]]:bg-card">
        {change.kind === 'update' && change.rename && renameDependents.length > 0 && (
          <p className="text-[length:var(--font-size-sm)]">
            <Plural
              value={renameDependents.length}
              one={`Another skill mentions /${change.name} and will need updating: ${dependentList}`}
              other={`These skills mention /${change.name} and will need updating: ${dependentList}`}
            />
          </p>
        )}
        {change.kind === 'delete' && (
          <>
            <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>It is removed from your library on every device that syncs.</Trans>
            </p>
            {change.dependents.length > 0 && (
              <p className="text-[length:var(--font-size-sm)]">
                <Trans>Still mentioned by: {change.dependents.map((name) => `/${name}`).join(', ')}</Trans>
              </p>
            )}
          </>
        )}
        <ProposalForm pending={pending} />
      </div>
    </div>
  )
}
