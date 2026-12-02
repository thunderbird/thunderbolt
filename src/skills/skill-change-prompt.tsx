/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useId } from 'react'
import { msg } from '@lingui/core/macro'
import { Plural, Trans, useLingui } from '@lingui/react/macro'
import { ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { diffWords } from './diff-words'
import type { PendingSkillChange, SkillChange, SkillContent } from './skill-change'

type SkillChangePromptProps = {
  pending: PendingSkillChange
}

const contentFields = ['label', 'description', 'instruction'] as const

type FieldProps = { name: string; value: string; before?: string }

const segmentClasses = {
  same: '',
  removed: 'rounded-sm bg-destructive/20 line-through',
  added: 'rounded-sm bg-green-500/20',
}

/**
 * One skill field. An edit shows a single inline diff, so only the words being removed are struck through and only
 * the words being added are highlighted.
 */
const Field = ({ name, value, before }: FieldProps) => (
  <div className="space-y-1">
    <p className="text-[length:var(--font-size-xs)] text-muted-foreground">{name}</p>
    <pre className="whitespace-pre-wrap rounded-md bg-muted p-2 text-[length:var(--font-size-sm)]">
      {before === undefined
        ? value
        : diffWords(before, value).map(({ type, text }, index) => (
            <span key={index} className={segmentClasses[type]}>
              {text}
            </span>
          ))}
    </pre>
  </div>
)

const fieldNames = {
  label: msg`Name`,
  description: msg`Description`,
  instruction: msg`Instructions`,
}

const FieldList = ({ content, before }: { content: SkillContent; before?: SkillContent }) => {
  const { i18n } = useLingui()
  return (
    <>
      {contentFields
        .filter((field) => !before || before[field] !== content[field])
        .map((field) => (
          <Field key={field} name={i18n._(fieldNames[field])} value={content[field]} before={before?.[field]} />
        ))}
    </>
  )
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

/**
 * Confirmation card for a skill edit the agent proposed. It sits above the
 * composer like the other approval prompts, and shows the full text being
 * written so the user decides on what will be saved, not on the agent's
 * description of it. Nothing is stored until Approve is pressed.
 */
export const SkillChangePrompt = ({ pending }: SkillChangePromptProps) => {
  const { t } = useLingui()
  const { change, decide } = pending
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

      {/* The whole text being approved stays reachable on a short screen: this region scrolls, the buttons below do not. */}
      <div className="mt-2 min-h-0 flex-1 space-y-2 overflow-y-auto">
        {change.kind === 'create' && <FieldList content={change} />}
        {change.kind === 'update' && change.rename && renameDependents.length > 0 && (
          <p className="text-[length:var(--font-size-sm)]">
            <Plural
              value={renameDependents.length}
              one={`Another skill mentions /${change.name} and will need updating: ${dependentList}`}
              other={`These skills mention /${change.name} and will need updating: ${dependentList}`}
            />
          </p>
        )}
        {change.kind === 'update' && change.rename && (
          <Field name={t`Slug`} value={`/${change.rename.to}`} before={`/${change.name}`} />
        )}
        {change.kind === 'update' && <FieldList content={change.after} before={change.before} />}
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
            <FieldList content={change} />
          </>
        )}
      </div>

      <div className="mt-3 flex shrink-0 items-center justify-end gap-2">
        <Button size="sm" variant="outline" onClick={() => decide('denied')}>
          <Trans>Deny</Trans>
        </Button>
        <Button size="sm" onClick={() => decide('approved')}>
          <Trans>Approve</Trans>
        </Button>
      </div>
    </div>
  )
}
