/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { MousePointer2 } from 'lucide-react'
import { Button } from '@/components/ui/button'

/** Replaces the toolbar while the user is picking an element on the page. */
export const IosSelectElementBar = ({ onCancel }: { onCancel: () => void }) => {
  const { t } = useLingui()
  return (
    <div role="status" className="flex items-center gap-3 rounded-full border bg-background p-2 pr-3 shadow-md">
      <span
        aria-hidden="true"
        className="grid size-11 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
      >
        <MousePointer2 className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[length:var(--font-size-sm)] font-medium">
          <Trans>Select an element</Trans>
        </p>
        <p className="truncate text-[length:var(--font-size-xs)] text-muted-foreground">
          <Trans>Tap to add it to the chat</Trans>
        </p>
      </div>
      <Button variant="secondary" className="rounded-full" aria-label={t`Cancel element selection`} onClick={onCancel}>
        <Trans>Cancel</Trans>
      </Button>
    </div>
  )
}
