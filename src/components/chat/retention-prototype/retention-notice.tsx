/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'

import { Button } from '@/components/ui/button'

import { kindCopy } from './retention-copy'
import { kindOf, type Retention } from './retention-model'
import type { NoticeCause } from './use-retention-prototype-state'
import { useRetentionLabels } from './use-retention-labels'

type RetentionNoticeProps = {
  retention: Retention
  cause: NoticeCause
  /** Only the latest line offers Change, so the transcript has one obvious entry point. */
  onChange?: () => void
}

/**
 * A quiet, centered transcript line recording what applies to the chat from
 * this point on. It reads as a system event, not a message bubble.
 */
export const RetentionNotice = ({ retention, cause, onChange }: RetentionNoticeProps) => {
  const labels = useRetentionLabels()
  const body = useNoticeBody(retention, cause)
  const Icon = kindCopy[kindOf(retention)].icon

  return (
    <div role="status" className="flex flex-col items-center gap-0.5 px-6 text-center text-muted-foreground">
      <p className="inline-flex items-center gap-1.5 text-[length:var(--font-size-sm)] font-medium">
        <Icon aria-hidden="true" className="size-[var(--icon-size-sm)]" />
        {labels.summary(retention)}
      </p>
      <p className="max-w-sm text-[length:var(--font-size-sm)] leading-snug">
        {body}
        {onChange && (
          <>
            {' '}
            <Button
              variant="link"
              onClick={onChange}
              className="h-auto p-0 text-[length:var(--font-size-sm)] font-normal text-muted-foreground underline underline-offset-4 hover:text-foreground"
            >
              <Trans>Change</Trans>
            </Button>
          </>
        )}
      </p>
    </div>
  )
}

const useNoticeBody = (retention: Retention, cause: NoticeCause): string => {
  const { t } = useLingui()
  const labels = useRetentionLabels()

  if (cause === 'org') {
    return t`Set by your organization for every session.`
  }
  if (cause === 'project') {
    return t`This session follows the Lisbon project’s setting.`
  }
  if (retention === 'keep') {
    return t`This session is saved and synced to your devices.`
  }
  if (retention === 'incognito') {
    return t`This session is no longer saved or synced. Your other devices remove their copy.`
  }
  const date = labels.deletesOn(retention)
  return t`This session will be deleted everywhere on ${date}.`
}
