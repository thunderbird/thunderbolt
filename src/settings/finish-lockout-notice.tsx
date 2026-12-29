/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'

type FinishLockoutNoticeProps = {
  deviceName: string
  isFinishing: boolean
  /** The build's org escrow key is unusable, so every lockout attempt fails until the app is updated. */
  isBlockedByEscrowKey: boolean
  onFinish: () => void
}

/**
 * Revoked, but the rotation that makes its account key worthless never landed
 * (THU-887). The "Revoked" badge on its own is the lie that ticket is about, so
 * this says what is still true and offers the one action that fixes it. Every
 * device on the account sees it, because the server derives the owed list
 * rather than the client that failed remembering it.
 *
 * When the build's escrow key is unusable the rotation cannot succeed, so the
 * action is withheld instead of offered as a retry that fails every time.
 */
export const FinishLockoutNotice = ({
  deviceName,
  isFinishing,
  isBlockedByEscrowKey,
  onFinish,
}: FinishLockoutNoticeProps) => {
  const { t } = useLingui()

  if (isBlockedByEscrowKey) {
    return (
      <div className="mt-3 flex flex-col gap-2 border-t pt-3">
        <p className="text-[length:var(--font-size-sm)] text-destructive" role="alert">
          <Trans>
            This device lost access, but your account key was not replaced — so it can still read data it already has,
            and anything written since. This app is built with an organization escrow key it can no longer use, so your
            account cannot be secured until your administrator updates the app.
          </Trans>
        </p>
      </div>
    )
  }

  return (
    <div className="mt-3 flex flex-col gap-2 border-t pt-3">
      <p className="text-[length:var(--font-size-sm)] text-destructive" role="alert">
        <Trans>
          This device lost access, but your account key was not replaced — so it can still read data it already has, and
          anything written since. Finish securing your account to lock it out.
        </Trans>
      </p>
      <div className="grid grid-cols-1 md:flex md:justify-end">
        <Button
          variant="outline"
          size="sm"
          aria-label={t`Finish securing after revoking ${deviceName}`}
          onClick={onFinish}
          disabled={isFinishing}
          isLoading={isFinishing}
          loadingLabel={t`Securing…`}
        >
          <Trans>Finish securing</Trans>
        </Button>
      </div>
    </div>
  )
}
