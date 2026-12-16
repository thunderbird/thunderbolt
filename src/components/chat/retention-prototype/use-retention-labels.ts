/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'

import { useFormatters } from '@/i18n/use-formatters'

import { deletionDate, durationLabels, isDuration, type Duration, type Retention } from './retention-model'

/**
 * Locale-aware labels for a retention value. Every surface reads from here so
 * the trigger, the picker, and the transcript line never disagree.
 */
export const useRetentionLabels = () => {
  const { t, i18n } = useLingui()
  const formatters = useFormatters()

  const duration = (value: Duration) => i18n._(durationLabels[value])
  const deletesOn = (value: Duration) => formatters.date(deletionDate(value))

  /** "Keep", "Auto-delete after 30 days", "Incognito". */
  const summary = (retention: Retention): string => {
    if (retention === 'keep') {
      return t`Keep`
    }
    if (retention === 'incognito') {
      return t`Incognito`
    }
    const length = duration(retention)
    return t`Auto-delete after ${length}`
  }

  /** Full accessible name for any control that opens the retention settings. */
  const controlName = (retention: Retention): string => {
    const current = summary(retention)
    return t`Session retention: ${current}`
  }

  /** Hover text for the icon-only header control: the state, and for auto-delete the date and duration. */
  const tooltip = (retention: Retention): string => {
    if (retention === 'keep') {
      return t`Saved and synced to your devices`
    }
    if (retention === 'incognito') {
      return t`Incognito: not saved or synced`
    }
    const date = deletesOn(retention)
    const length = duration(retention)
    return t`Deletes on ${date}, ${length} after the last message`
  }

  /** One line under the duration choices explaining when deletion happens. */
  const deletionHint = (retention: Retention): string | undefined => {
    if (!isDuration(retention)) {
      return undefined
    }
    const date = deletesOn(retention)
    return t`Deletes on ${date}. New messages push the date back.`
  }

  return { duration, deletesOn, summary, controlName, tooltip, deletionHint }
}
