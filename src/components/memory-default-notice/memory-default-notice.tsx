/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Brain } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { NotificationCard } from '@/components/ui/notification-card'
import { useAppName } from '@/lib/branding-selectors'
import { useMemoryDefaultNoticeState } from './use-memory-default-notice-state'

/** Tells an existing user, once, that Saved memories is now on by default and where to turn it off. */
export const MemoryDefaultNotice = () => {
  const { t } = useLingui()
  const appName = useAppName()
  const { isOpen, dismiss, openSettings } = useMemoryDefaultNoticeState()
  const message = t`Saved memories is now on`
  const details = t`${appName} can remember lasting preferences and facts you share. You can turn this off anytime in Settings → Memory.`

  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {isOpen && (
          <>
            <p>{message}</p>
            <p>{details}</p>
          </>
        )}
      </div>
      <NotificationCard
        open={isOpen}
        icon={<Brain className="size-[var(--icon-size-default)] text-primary" />}
        message={message}
        details={<p className="mt-1 text-[length:var(--font-size-xs)] text-muted-foreground">{details}</p>}
        actions={
          <>
            <Button size="sm" onClick={openSettings}>
              <Trans>Memory settings</Trans>
            </Button>
            <Button size="sm" variant="ghost" onClick={dismiss}>
              <Trans>Got it</Trans>
            </Button>
          </>
        }
        onDismiss={dismiss}
      />
    </>
  )
}
