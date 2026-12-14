/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { connectionModalSurfaceClass } from '@/components/ui/modal-styles'
import { AccountEntryModal } from '@/account-entry/account-entry-modal'
import { isSsoMode } from '@/lib/auth-mode'
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from '@/components/ui/responsive-modal'
import { Trans } from '@lingui/react/macro'

type SignInModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess?: () => void
}

/** All email sign-in entry points share the account form; managed servers retain SSO. */
export const SignInModal = ({ open, onOpenChange, onSuccess }: SignInModalProps) => {
  if (!isSsoMode()) {
    return <AccountEntryModal open={open} onOpenChange={onOpenChange} onAuthenticated={onSuccess} />
  }
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange} className={connectionModalSurfaceClass}>
      <ResponsiveModalContent centered className="flex flex-col gap-4">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>
            <Trans>Sign In</Trans>
          </ResponsiveModalTitle>
          <ResponsiveModalDescription>
            <Trans>Continue with your organization's sign-in to connect to this server.</Trans>
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>
        <Button onClick={() => window.location.assign('/sso-redirect')}>
          <Trans>Continue with organization</Trans>
        </Button>
      </ResponsiveModalContent>
    </ResponsiveModal>
  )
}
