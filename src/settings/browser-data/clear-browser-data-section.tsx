/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { clearAllBrowserProfiles } from '@/browser/browser-profile'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { isTauriDesktop } from '@/lib/platform'

/** Settings → Preferences → Data: sign out of every site the in-app browser remembers, in every chat. */
export const ClearBrowserDataSection = () => {
  const { t } = useLingui()
  const [open, setOpen] = useState(false)
  const [isClearing, setIsClearing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!isTauriDesktop()) {
    return null
  }

  const handleConfirm = async () => {
    setIsClearing(true)
    setError(null)
    try {
      await clearAllBrowserProfiles()
      setOpen(false)
    } catch (clearError) {
      setOpen(false)
      setError(String(clearError))
    } finally {
      setIsClearing(false)
    }
  }

  return (
    <>
      <div className="h-px bg-border -mx-6" />

      <div className="flex flex-col gap-2">
        <label htmlFor="clear-browser-data-button" className="text-sm font-medium">
          <Trans>Browser Data</Trans>
        </label>
        <p id="clear-browser-data-description" className="text-sm text-muted-foreground">
          <Trans>
            The in-app browser keeps each chat's logins, cookies and site data on this device. Clearing closes every
            browser tab and signs you out of those sites.
          </Trans>
        </p>
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <Button
          id="clear-browser-data-button"
          variant="secondary"
          aria-describedby="clear-browser-data-description"
          isLoading={isClearing}
          loadingLabel={t`Clearing…`}
          onClick={() => setOpen(true)}
        >
          <Trans>Clear Browser Data</Trans>
        </Button>
        <ConfirmActionDialog
          open={open}
          title={t`Clear Browser Data?`}
          description={t`This closes every browser tab and deletes the logins, cookies and site data saved for all of your chats on this device.`}
          confirmLabel={t`Clear Browser Data`}
          isPending={isClearing}
          onConfirm={() => void handleConfirm()}
          onCancel={() => setOpen(false)}
        />
      </div>
    </>
  )
}
