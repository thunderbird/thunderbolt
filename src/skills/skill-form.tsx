/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Info } from 'lucide-react'
import { useTransition, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useAutofocusOnMount } from '@/hooks/use-autofocus-on-mount'
import { validateSkillName } from '@/dal'
import { DiffText } from './diff-text'
import { useSkillFormState, type SkillFormMode, type SkillFormValues } from './use-skill-form-state'

export type { SkillFormMode, SkillFormValues }

/** Stands in for a read-only input whose value differs from the saved skill, showing the change as an inline diff. */
const DiffBox = ({
  labelId,
  before,
  after,
  className,
}: {
  labelId: string
  before: string
  after: string
  className?: string
}) => (
  <div
    role="textbox"
    aria-readonly="true"
    aria-labelledby={labelId}
    data-testid="skill-field-diff"
    className={cn(
      'whitespace-pre-wrap rounded-lg border border-border bg-background px-3 py-2 dark:bg-input text-[length:var(--font-size-body)] shadow-xs',
      className,
    )}
  >
    <DiffText before={before} after={after} />
  </div>
)

/**
 * Plain-text create/edit form. The user types a free-text Name; the slug
 * auto-generates from it until the user edits the slug directly (clearing the
 * slug hands control back to auto-generation). Edit mode never auto-rewrites
 * the slug — renaming an existing skill must not silently break `/tokens`
 * already used in chats.
 *
 * Renders as plain panel content — the skills view hosts it inside the shared
 * DetailPanel, which owns the "Create Skill"/"Edit Skill" header and the
 * close affordance (close behaves as Cancel, including the dirty guard).
 */
export const SkillForm = ({
  onCancel,
  onSubmit,
  onDirtyChange,
  onSlugChange,
  resetSignal,
  mode = 'create',
  initialValues,
  slugError,
  submitError,
  allowUnchanged = false,
  labels,
  readOnly = false,
  diffFrom,
  footerExtra,
  submitDisabled = false,
}: {
  onCancel: () => void
  /** May be async; the parent owns failure handling (it reports errors back
   *  via `slugError`/`submitError` and never lets the promise reject). */
  onSubmit: (values: SkillFormValues) => void | Promise<void>
  onDirtyChange?: (dirty: boolean) => void
  /** Fires whenever the user edits the slug (directly or via auto-generation).
   *  Used to clear stale parent-side uniqueness errors so they don't persist
   *  past the edit that invalidates them. Receives the new slug. */
  onSlugChange?: (slug: string) => void
  /** Increment to force the form to reset back to {@link initialValues}. */
  resetSignal?: number
  mode?: SkillFormMode
  initialValues?: SkillFormValues
  /** Inline slug-uniqueness error from the DAL pre-check. */
  slugError?: string | null
  /** Generic save-failure message shown next to the submit button. */
  submitError?: string | null
  /** Enable the submit button on an edit that has not changed, for a host that asks the user to confirm values as proposed. */
  allowUnchanged?: boolean
  /** Replacement button text, for a host that decides rather than saves. */
  labels?: { submit: string; submitting: string }
  /** Show the values without letting them be edited, for a host that asks the user to confirm what will be removed. */
  readOnly?: boolean
  /** With `readOnly`: the skill as it is saved. A field that differs from it shows as an inline diff in place of its input. */
  diffFrom?: SkillFormValues
  /** Extra footer action between Cancel and the submit button. */
  footerExtra?: ReactNode
  /** Hold the submit button disabled, for a host that must not take a click yet. */
  submitDisabled?: boolean
}) => {
  const { t } = useLingui()
  const {
    label,
    slug,
    description,
    instruction,
    isDirty,
    handleLabelChange,
    handleSlugChange,
    handleDescriptionChange,
    handleInstructionChange,
  } = useSkillFormState({ mode, initialValues, resetSignal, onDirtyChange, onSlugChange })
  const [isPending, startTransition] = useTransition()

  // In `create` mode the user just clicked "+" — land ready to type a name.
  // Edit mode skips this so we don't steal focus from a user who clicked
  // into a specific skill to change one field.
  const nameInputRef = useAutofocusOnMount<HTMLInputElement>(mode === 'create' && !readOnly)

  // Surface AgentSkills-spec violations inline as soon as the user has typed
  // something, but don't shout at an empty initial state. Validate against the
  // trimmed value — `handleSubmit` submits the trimmed slug, so the two must
  // agree.
  const trimmedSlug = slug.trim()
  const localSlugError = trimmedSlug === '' ? null : validateSkillName(trimmedSlug)
  // Block submission while a server-side slug error (e.g. SkillNameTakenError)
  // is still showing — slug edits clear it, so the button re-enables on the
  // next keystroke.
  const canSubmit =
    label.trim() !== '' &&
    trimmedSlug !== '' &&
    description.trim() !== '' &&
    instruction.trim() !== '' &&
    localSlugError === null &&
    !slugError
  const canSave = canSubmit && !isPending && !submitDisabled && (mode === 'create' || allowUnchanged || isDirty)

  const changedFrom = (before: string | undefined, now: string) =>
    readOnly && before !== undefined && before !== now ? before : null

  const labelBefore = changedFrom(diffFrom?.label, label)
  const slugBefore = changedFrom(diffFrom?.name, slug)
  const descriptionBefore = changedFrom(diffFrom?.description, description)
  const instructionBefore = changedFrom(diffFrom?.instruction, instruction)

  const handleSubmit = () => {
    if (!canSave) {
      return
    }
    startTransition(async () => {
      await onSubmit({
        name: trimmedSlug,
        label: label.trim(),
        description: description.trim(),
        instruction: instruction.trim(),
      })
    })
  }

  return (
    // No background of its own: inherits the hosting detail panel's surface. The desktop gap keeps the
    // Instructions box off the footer's hairline, as the other panel forms' gap-5 does.
    <section className="flex min-h-full flex-col text-foreground md:h-full md:min-h-0 md:flex-1 md:gap-5">
      <div className="flex flex-col gap-5 md:min-h-0 md:flex-1">
        <div className="flex flex-col gap-2">
          <label id="skill-label-text" htmlFor="skill-label" className="text-base text-foreground">
            <Trans>Name</Trans>
          </label>
          {labelBefore !== null ? (
            <DiffBox labelId="skill-label-text" before={labelBefore} after={label} className="md:min-h-9" />
          ) : (
            <Input
              id="skill-label"
              ref={nameInputRef}
              placeholder={t`Daily Brief`}
              value={label}
              onChange={(e) => handleLabelChange(e.target.value)}
              readOnly={readOnly}
              className="md:h-9"
            />
          )}
          <div className="mt-1 flex flex-col gap-2">
            <label id="skill-slug-text" htmlFor="skill-slug" className="text-base text-foreground">
              <Trans>Slug</Trans>
            </label>
            {slugBefore !== null ? (
              <DiffBox labelId="skill-slug-text" before={slugBefore} after={slug} className="md:min-h-9" />
            ) : (
              <Input
                id="skill-slug"
                placeholder={t`daily-brief`}
                value={slug}
                onChange={(event) => handleSlugChange(event.target.value)}
                readOnly={readOnly}
                aria-invalid={localSlugError || slugError ? true : undefined}
                className="md:h-9"
              />
            )}
            {(localSlugError ?? slugError) && <p className="text-sm text-destructive">{localSlugError ?? slugError}</p>}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <label
            id="skill-description-text"
            htmlFor="skill-description"
            className="flex items-center gap-1.5 text-base text-foreground"
          >
            <Trans>Description</Trans>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={t`What is this for?`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Info size={14} strokeWidth={1.75} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-[202px]">
                <Trans>Helps the agent decide when to use this skill. Be specific about when it applies.</Trans>
              </TooltipContent>
            </Tooltip>
          </label>
          {descriptionBefore !== null ? (
            <DiffBox
              labelId="skill-description-text"
              before={descriptionBefore}
              after={description}
              className="min-h-20 md:min-h-16"
            />
          ) : (
            <Textarea
              id="skill-description"
              rows={3}
              placeholder={t`When to use this skill…`}
              value={description}
              onChange={(e) => handleDescriptionChange(e.target.value)}
              readOnly={readOnly}
            />
          )}
        </div>

        <div className="flex flex-col gap-2 md:min-h-0 md:flex-1">
          <label id="skill-instruction-text" htmlFor="skill-instruction" className="text-base text-foreground">
            <Trans>Instructions</Trans>
          </label>
          {instructionBefore !== null ? (
            <DiffBox
              labelId="skill-instruction-text"
              before={instructionBefore}
              after={instruction}
              className="min-h-48"
            />
          ) : (
            <Textarea
              id="skill-instruction"
              placeholder={t`What the assistant should do…`}
              value={instruction}
              onChange={(e) => handleInstructionChange(e.target.value)}
              readOnly={readOnly}
              className="min-h-48 resize-y md:min-h-0 md:flex-1 md:resize-none"
            />
          )}
        </div>
      </div>

      <FormFooter>
        {submitError && (
          <p role="alert" className="min-w-0 flex-1 truncate text-sm text-destructive">
            {submitError}
          </p>
        )}
        <ResponsiveModalCancel onClick={onCancel} className="dark:hover:bg-accent" />
        {footerExtra}
        <Button
          isLoading={isPending}
          loadingLabel={labels?.submitting ?? (mode === 'edit' ? t`Saving…` : t`Creating…`)}
          disabled={!canSave}
          onClick={handleSubmit}
        >
          {labels?.submit ?? (mode === 'edit' ? t`Save` : t`Create`)}
        </Button>
      </FormFooter>
    </section>
  )
}
