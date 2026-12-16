/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { Lock } from 'lucide-react'
import type { MessageDescriptor } from '@lingui/core'
import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

import {
  kindCopy,
  kindOrder,
  notAllowedLabel,
  offlineDevicesNote,
  orgCapNote,
  orgSetLabel,
  retentionTitle,
  sideEffectsNote,
} from './retention-copy'
import {
  durations,
  isAllowed,
  isDuration,
  isLocked,
  kindOf,
  type DefaultSource,
  type Duration,
  type OrgPolicy,
  type Retention,
  type RetentionKind,
} from './retention-model'
import { useRetentionLabels } from './use-retention-labels'

export type RetentionPickerProps = {
  value: Retention
  lastDuration: Duration
  policy: OrgPolicy
  defaultSource: DefaultSource
  defaultRetention: Retention
  onChoose: (retention: Retention) => void
  /** Popovers use the compact type scale; the detail panel and modal use text-sm. */
  size?: 'compact' | 'roomy'
  /**
   * The surface's own heading. When given, it shares a row with the
   * project-reset link; without it (the modal, whose title sits apart), the
   * link follows the project sentence inline.
   */
  heading?: ReactNode
  /**
   * Options this session can't take for a reason other than org policy, each
   * with the hint shown in place of its description (e.g. incognito once a
   * session has messages).
   */
  unavailable?: Partial<Record<RetentionKind, MessageDescriptor>>
}

/** A kind is selectable when at least one of its values passes the policy. */
const kindAllowed = (kind: RetentionKind, policy: OrgPolicy): boolean =>
  kind === 'auto' ? durations.some((value) => isAllowed(value, policy)) : isAllowed(kind, policy)

/** The value to pick for a kind: the remembered duration if allowed, else the first allowed one. */
const valueForKind = (kind: RetentionKind, lastDuration: Duration, policy: OrgPolicy): Retention => {
  if (kind !== 'auto') {
    return kind
  }
  if (isAllowed(lastDuration, policy)) {
    return lastDuration
  }
  return durations.find((value) => isAllowed(value, policy)) ?? lastDuration
}

/**
 * The one control every prototype surface shares: three mutually exclusive
 * options as a radio group, with durations as a segmented control under
 * Auto-delete. Locked policies collapse to a read-only summary.
 */
export const RetentionPicker = ({
  value,
  lastDuration,
  policy,
  defaultSource,
  defaultRetention,
  onChoose,
  size = 'compact',
  heading,
  unavailable = {},
}: RetentionPickerProps) => {
  const { i18n } = useLingui()
  const compact = size === 'compact'
  const bodyText = compact ? 'text-[length:var(--font-size-sm)]' : 'text-sm'
  const detailText = compact ? 'text-[length:var(--font-size-xs)]' : 'text-sm'
  const selectedKind = kindOf(value)
  const locked = isLocked(policy)
  const overridingProject = !locked && defaultSource === 'project' && value !== defaultRetention
  const resetTo = (textClass: string) =>
    overridingProject ? <ResetToProject onReset={() => onChoose(defaultRetention)} detailText={textClass} /> : undefined
  // Compact popovers inset their heading to the option rows; roomy surfaces align it to the section edge.
  const headingRow = heading !== undefined && (
    <div className={cn('flex min-h-6 items-center justify-between gap-3', compact && 'px-3')}>
      {heading}
      {/* In the panel the heading is the small uppercase section title; match its size. */}
      {resetTo(compact ? detailText : 'text-xs')}
    </div>
  )

  if (locked) {
    return (
      <div className="flex flex-col gap-2">
        {headingRow}
        <LockedSummary value={value} bodyText={bodyText} detailText={detailText} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {headingRow}
      {defaultSource === 'project' && (
        <ProjectDefault
          following={value === defaultRetention}
          projectDefault={defaultRetention}
          inlineReset={heading === undefined ? resetTo(detailText) : undefined}
          detailText={detailText}
        />
      )}
      {policy === 'max30d' && (
        <p className={cn('flex items-center gap-1.5 px-3 text-muted-foreground', detailText)}>
          <Lock aria-hidden="true" className="size-3 shrink-0" />
          {i18n._(orgCapNote)}
        </p>
      )}
      <div
        role="radiogroup"
        aria-label={i18n._(retentionTitle)}
        onKeyDown={(event) => {
          // The duration segmented control nests inside and handles its own arrows.
          const onRadio = event.target instanceof HTMLElement && event.target.dataset.kind !== undefined
          const next = arrowTarget(event.key, selectedKind, policy)
          if (!onRadio || next === undefined) {
            return
          }
          event.preventDefault()
          onChoose(valueForKind(next, lastDuration, policy))
          event.currentTarget.querySelector<HTMLElement>(`[data-kind="${next}"]`)?.focus()
        }}
        className="flex flex-col gap-0.5"
      >
        {kindOrder.map((kind) => {
          const copy = kindCopy[kind]
          const unavailableHint = unavailable[kind]
          const allowed = kindAllowed(kind, policy) && !unavailableHint
          const selected = selectedKind === kind
          return (
            <div
              key={kind}
              className={cn('rounded-lg transition-colors', selected && 'bg-accent dark:bg-secondary/60')}
            >
              <button
                type="button"
                role="radio"
                data-kind={kind}
                aria-checked={selected}
                // Roving focus: Tab lands on the chosen option, arrows move between options.
                tabIndex={selected ? 0 : -1}
                aria-disabled={!allowed}
                onClick={() => allowed && onChoose(valueForKind(kind, lastDuration, policy))}
                className={cn(
                  'flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  allowed && !selected && 'cursor-pointer hover:bg-muted',
                  !allowed && 'cursor-not-allowed opacity-50',
                )}
              >
                <RadioDot selected={selected} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className={cn('flex items-center gap-1.5 font-medium', bodyText)}>
                    <copy.icon
                      aria-hidden="true"
                      className={cn('size-[var(--icon-size-sm)] shrink-0', !selected && 'text-muted-foreground')}
                    />
                    {i18n._(copy.title)}
                  </span>
                  <span className={cn('leading-snug text-muted-foreground', detailText)}>
                    {i18n._(allowed ? copy.description : (unavailableHint ?? notAllowedLabel))}
                  </span>
                </span>
              </button>
              {selected && kind === 'auto' && (
                <DurationChoices value={value} policy={policy} onChoose={onChoose} detailText={detailText} />
              )}
            </div>
          )
        })}
      </div>
      {selectedKind !== 'keep' && <FinePrint kind={selectedKind} className={cn('px-3', detailText)} />}
    </div>
  )
}

const RadioDot = ({ selected }: { selected: boolean }) => (
  <span
    aria-hidden="true"
    className={cn(
      'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors',
      selected ? 'border-brand-muted' : 'border-muted-foreground/40',
    )}
  >
    {selected && <span className="size-2 rounded-full bg-brand-muted [background-image:var(--gradient-brand-muted)]" />}
  </span>
)

const DurationChoices = ({
  value,
  policy,
  onChoose,
  detailText,
}: {
  value: Retention
  policy: OrgPolicy
  onChoose: (retention: Retention) => void
  detailText: string
}) => {
  const { t } = useLingui()
  const labels = useRetentionLabels()
  return (
    // pl-10 lines the control up with the option text: 12px inset + 16px dot + 12px gap.
    <div className="flex flex-col gap-2 pr-3 pb-3 pl-10">
      {/* Segmented control: a muted track with the chosen segment lifted onto the page surface. */}
      <ToggleGroup
        type="single"
        size="sm"
        value={isDuration(value) ? value : undefined}
        // Radix reports '' when the active item is pressed again; keep the current value.
        onValueChange={(next) => isDuration(next) && onChoose(next)}
        aria-label={t`Delete after`}
        className="w-full gap-0.5 rounded-lg bg-foreground/[0.07] p-0.5 dark:bg-background/60"
      >
        {durations.map((duration) => (
          <ToggleGroupItem
            key={duration}
            value={duration}
            disabled={!isAllowed(duration, policy)}
            className="h-7 rounded-md text-[length:var(--font-size-xs)] font-normal text-muted-foreground first:rounded-md last:rounded-md hover:bg-transparent hover:text-foreground data-[state=on]:bg-panel data-[state=on]:font-medium data-[state=on]:text-foreground data-[state=on]:shadow-sm data-[state=on]:ring-1 data-[state=on]:ring-border/70 dark:data-[state=on]:bg-secondary"
          >
            {labels.duration(duration)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <p className={cn('leading-snug text-muted-foreground', detailText)}>{labels.deletionHint(value)}</p>
    </div>
  )
}

const ProjectDefault = ({
  following,
  projectDefault,
  inlineReset,
  detailText,
}: {
  following: boolean
  projectDefault: Retention
  inlineReset: ReactNode
  detailText: string
}) => {
  const { t } = useLingui()
  const labels = useRetentionLabels()
  const summary = labels.summary(projectDefault)
  return (
    <p className={cn('px-3 leading-snug text-muted-foreground', detailText)}>
      {following ? t`Following the Lisbon project: ${summary}.` : t`The Lisbon project uses ${summary}.`}
      {inlineReset && <> {inlineReset}</>}
    </p>
  )
}

const ResetToProject = ({ onReset, detailText }: { onReset: () => void; detailText: string }) => {
  const { t } = useLingui()
  return (
    <Button
      variant="link"
      onClick={onReset}
      className={cn(
        'h-auto shrink-0 p-0 font-normal text-muted-foreground underline underline-offset-4 hover:text-foreground',
        detailText,
      )}
    >
      {t`Use project setting`}
    </Button>
  )
}

const LockedSummary = ({ value, bodyText, detailText }: { value: Retention; bodyText: string; detailText: string }) => {
  const { i18n } = useLingui()
  const labels = useRetentionLabels()
  const copy = kindCopy[kindOf(value)]
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-3 rounded-lg bg-muted/60 px-3 py-2.5">
        <copy.icon aria-hidden="true" className="mt-0.5 size-[var(--icon-size-sm)] shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className={cn('font-medium', bodyText)}>{labels.summary(value)}</p>
          <p className={cn('leading-snug text-muted-foreground', detailText)}>
            {labels.deletionHint(value) ?? i18n._(copy.description)}
          </p>
        </div>
      </div>
      <p className={cn('flex items-center gap-1.5 px-1 text-muted-foreground', detailText)}>
        <Lock aria-hidden="true" className="size-3 shrink-0" />
        {i18n._(orgSetLabel)}
      </p>
      <FinePrint kind={kindOf(value)} className={cn('px-1', detailText)} />
    </div>
  )
}

/**
 * The limits of deletion, stated once under the options. Auto-delete warns
 * about offline devices; incognito never synced, so only the side effects apply.
 */
const FinePrint = ({ kind, className }: { kind: RetentionKind; className: string }) => {
  const { i18n } = useLingui()
  return (
    <p className={cn('leading-snug text-muted-foreground', className)}>
      {kind === 'auto' && `${i18n._(offlineDevicesNote)} `}
      {i18n._(sideEffectsNote)}
    </p>
  )
}

const arrowSteps: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/** The next allowed option in the arrow key's direction, wrapping, or undefined for other keys. */
const arrowTarget = (key: string, current: RetentionKind, policy: OrgPolicy): RetentionKind | undefined => {
  const step = arrowSteps[key]
  if (step === undefined) {
    return undefined
  }
  const allowed = kindOrder.filter((kind) => kindAllowed(kind, policy))
  const index = allowed.indexOf(current)
  return allowed[(index + step + allowed.length) % allowed.length]
}
