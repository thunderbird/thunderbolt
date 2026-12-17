/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'

/** Returns every branding value to its default, behind a confirmation. */
export const ResetAllButton = ({ onReset, disabled }: { onReset?: () => void; disabled?: boolean }) => {
  const { t } = useLingui()
  const [isConfirming, setIsConfirming] = useState(false)

  return (
    <>
      <Button
        variant="ghost"
        className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
        disabled={disabled}
        onClick={() => setIsConfirming(true)}
      >
        <Trans>Reset all</Trans>
      </Button>
      <ConfirmActionDialog
        open={isConfirming}
        title={t`Reset all branding?`}
        description={t`Every color, font, logo and link returns to its default. Nothing changes until you save.`}
        confirmLabel={t`Reset all`}
        confirmVariant="destructive"
        onConfirm={() => {
          onReset?.()
          setIsConfirming(false)
        }}
        onCancel={() => setIsConfirming(false)}
      />
    </>
  )
}
