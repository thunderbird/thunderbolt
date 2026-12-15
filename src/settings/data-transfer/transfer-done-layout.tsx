/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { GradientCircleCheck } from '@/components/ui/gradient-circle-check'
import { GradientTriangleAlert } from '@/components/ui/gradient-triangle-alert'
import { Trans } from '@lingui/react/macro'
import { initialFocusProps, TransferStepLayout } from './transfer-surface'

/** One row of a result's compact list: a label and its value, already formatted. */
export type TransferCount = { label: string; value: string }

type TransferDoneLayoutProps = {
  /** Shows the warning icon instead of the check: the transfer stopped, failed, or left something out. */
  needsAttention: boolean
  headline: string
  /** Only what went wrong or was left out, as one short sentence; null when nothing did. */
  exception: string | null
  counts: TransferCount[]
  /** Marks the headline for e2e. */
  headlineTestId?: string
  onDone: () => void
}

/**
 * The last step of a transfer dialog, shared by export and import: a centred icon and headline, the exceptions as one
 * sentence, a compact list of what was written, and Done.
 */
export const TransferDoneLayout = ({
  needsAttention,
  headline,
  exception,
  counts,
  headlineTestId,
  onDone,
}: TransferDoneLayoutProps) => (
  <TransferStepLayout
    title={headline}
    titleTestId={headlineTestId}
    icon={
      needsAttention ? (
        <GradientTriangleAlert className="mx-auto size-12 shrink-0" />
      ) : (
        <GradientCircleCheck className="mx-auto size-12 shrink-0" />
      )
    }
    description={exception ?? headline}
    descriptionClassName={exception ? undefined : 'sr-only'}
    footer={
      // Focus lands here when the result replaces the progress step.
      <Button onClick={onDone} autoFocus {...initialFocusProps}>
        <Trans>Done</Trans>
      </Button>
    }
  >
    {counts.length > 0 && (
      <dl className="flex flex-col gap-1 rounded-xl border border-border px-4 py-3 text-left text-sm">
        {counts.map(({ label, value }, index) => (
          // Two translated labels can read the same, so the position keys the row.
          <div key={index} className="flex items-baseline justify-between gap-4">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 truncate font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    )}
  </TransferStepLayout>
)
