/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { AccountEntryForm } from '@/account-entry/account-entry-form'
import { useAccountConnectionState } from '@/account-entry/use-account-connection-state'
import { useAppName } from '@/lib/branding-selectors'
import { BackButton } from '@/components/ui/back-button'
import { connectionModalSurfaceClass } from '@/components/ui/modal-styles'
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from '@/components/ui/responsive-modal'

type AccountEntryModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAuthenticated?: () => void
}

const AccountEntryModalContent = ({ onOpenChange, onAuthenticated }: Omit<AccountEntryModalProps, 'open'>) => {
  const appName = useAppName()
  const state = useAccountConnectionState(undefined, {
    onSignInSuccess: onAuthenticated ?? (() => onOpenChange(false)),
  })
  return (
    <>
      <ResponsiveModalHeader className="sr-only">
        <ResponsiveModalTitle>
          <Trans>Connect to {appName}</Trans>
        </ResponsiveModalTitle>
        <ResponsiveModalDescription>
          <Trans>Continue with your email address.</Trans>
        </ResponsiveModalDescription>
      </ResponsiveModalHeader>
      <ResponsiveModalContent centered className="min-h-0">
        <AccountEntryForm serverState={state} />
      </ResponsiveModalContent>
      {state.canGoBack && (
        <div className="flex shrink-0 pt-2">
          <BackButton onClick={state.goBack} />
        </div>
      )}
    </>
  )
}

/** Reuses onboarding's email sign-in flow for account entry points in the app. */
export const AccountEntryModal = ({ open, ...props }: AccountEntryModalProps) => (
  <ResponsiveModal open={open} onOpenChange={props.onOpenChange} className={connectionModalSurfaceClass}>
    {open && <AccountEntryModalContent {...props} />}
  </ResponsiveModal>
)
