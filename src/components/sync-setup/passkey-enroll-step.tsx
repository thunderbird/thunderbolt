/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { IconCircle } from '@/components/onboarding/icon-circle'
import { Fingerprint } from 'lucide-react'
import { ConfirmIdentityStep } from './confirm-identity-step'
import { usePasskeyEnrollState } from './use-passkey-enroll-state'
import { WizardStep, type WizardStepLayout } from '@/components/ui/wizard-step'

type PasskeyEnrollStepProps = {
  layout?: WizardStepLayout
  isFinishing?: boolean
  /** Enroll the passkey to unlock sync; false creates a sign-in-only passkey. */
  unlocksSync: boolean
  /** Leaves the step — after enrolling, after skipping, or after a passkey that can't unlock sync. */
  onDone: () => void
  /** Reports an enrollment in flight, so the modal can't be closed mid-way. */
  onBusyChange?: (isBusy: boolean) => void
}

/**
 * Passkey step: turn the account's passkey into a way to unlock sync on new
 * devices, so they don't need approval from another device. With `unlocksSync`
 * off, it adds a passkey for sign-in only.
 */
export const PasskeyEnrollStep = ({
  unlocksSync,
  onDone,
  onBusyChange,
  layout = 'inline',
  isFinishing = false,
}: PasskeyEnrollStepProps) => {
  const { hasPasskey, isLoading, status, enroll, onReauthenticated } = usePasskeyEnrollState({
    unlocksSync,
    onEnrolled: onDone,
    onBusyChange,
  })

  if (status === 'needs-reauth') {
    return <ConfirmIdentityStep onConfirmed={onReauthenticated} onSkip={onDone} layout={layout} />
  }

  return (
    <WizardStep
      layout={layout}
      icon={
        <IconCircle>
          <Fingerprint className="size-8 text-primary" />
        </IconCircle>
      }
      title={unlocksSync ? <Trans>Unlock sync with a passkey</Trans> : <Trans>Sign in faster next time</Trans>}
      description={
        unlocksSync ? (
          <Trans>
            Turn on sync on new devices with just your passkey, no approval needed. Anyone with access to your passkey
            can unlock your data.
          </Trans>
        ) : (
          <Trans>
            Use your fingerprint, face, or device PIN to sign in instead of an email code. Email sign-in still works
            too.
          </Trans>
        )
      }
      actions={
        status === 'no-prf' || status === 'enrolled' ? (
          <Button onClick={onDone} isLoading={isFinishing}>
            <Trans>Continue</Trans>
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onDone} disabled={status === 'working' || isFinishing}>
              <Trans>Not now</Trans>
            </Button>
            <Button onClick={enroll} isLoading={status === 'working'} disabled={isLoading || isFinishing}>
              {hasPasskey ? <Trans>Use passkey</Trans> : <Trans>Create passkey</Trans>}
            </Button>
          </>
        )
      }
    >
      {status === 'no-prf' && (
        <p className="text-center text-sm text-muted-foreground">
          <Trans>
            This passkey can sign you in, but it can&apos;t unlock sync. You can still approve new devices or use your
            recovery phrase.
          </Trans>
        </p>
      )}
      {status === 'error' && (
        <p role="alert" className="text-center text-sm text-destructive">
          <Trans>Couldn&apos;t set up the passkey. Please try again.</Trans>
        </p>
      )}
    </WizardStep>
  )
}
