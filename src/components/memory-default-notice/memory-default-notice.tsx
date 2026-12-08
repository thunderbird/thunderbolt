/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Brain, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TopBanner } from '@/components/ui/top-banner'
import { useAppName } from '@/lib/branding-selectors'
import { useMemoryDefaultNotice } from './memory-default-notice-provider'

/** Tells an existing user, once, that Saved memories is now on by default and where to turn it off. */
export const MemoryDefaultNotice = ({ stacked }: { stacked?: boolean }) => {
  const { t } = useLingui()
  const appName = useAppName()
  const { isOpen, dismiss, openSettings } = useMemoryDefaultNotice()
  if (!isOpen) {
    return null
  }

  return (
    <TopBanner
      label={t`Memory notice`}
      stacked={stacked}
      icon={<Brain className="size-[var(--icon-size-default)] text-primary" aria-hidden />}
      title={<Trans>Saved memories is now on.</Trans>}
      description={
        <Trans>
          {appName} can remember lasting preferences and facts you share. You can turn this off anytime in Settings →
          Memory.
        </Trans>
      }
      actions={
        <>
          <Button variant="outline" size="sm" onClick={() => void openSettings()}>
            <Trans>Memory settings</Trans>
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={() => void dismiss()} aria-label={t`Dismiss`}>
            <X className="size-[var(--icon-size-sm)]" aria-hidden />
          </Button>
        </>
      }
    />
  )
}
