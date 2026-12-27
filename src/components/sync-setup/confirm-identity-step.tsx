/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { IconCircle } from '@/components/onboarding/icon-circle'
import { ConfirmIdentityCodeStep } from './confirm-identity-code-step'
import { Button } from '@/components/ui/button'
import { isLocalhostUrl } from '@/lib/utils'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { Fingerprint } from 'lucide-react'
import { useConfirmIdentityState } from './use-confirm-identity-state'
import { WizardStep, type WizardStepLayout } from '@/components/ui/wizard-step'

type ConfirmIdentityStepProps = {
  layout?: WizardStepLayout
  /** The user entered a valid code, so the session is recent again. */
  onConfirmed: () => void
  onSkip: () => void
}

/**
 * Shown when adding a passkey needs a recent sign-in. The user confirms with an
 * emailed code right here, without leaving sync setup or signing out.
 */
export const ConfirmIdentityStep = ({ onConfirmed, onSkip, layout = 'inline' }: ConfirmIdentityStepProps) => {
  const { t } = useLingui()
  const { email, state, actions } = useConfirmIdentityState({ onConfirmed })
  const isLocalhost = isLocalhostUrl(useLocalSettingsStore((s) => s.cloudUrl))

  if (state.status === 'sent' || state.status === 'resending' || state.status === 'verifying') {
    return (
      <ConfirmIdentityCodeStep
        email={email}
        otp={state.otp}
        status={state.status}
        errorMessage={state.errorMessage}
        isLocalhost={isLocalhost}
        onOtpChange={actions.setOtp}
        onOtpComplete={actions.verify}
        onResend={actions.resend}
        onCancel={actions.cancel}
        variant={layout === 'wizard' ? 'wizard' : 'modal'}
      />
    )
  }

  return (
    <WizardStep
      layout={layout}
      icon={
        <IconCircle>
          <Fingerprint className="size-8 text-primary" />
        </IconCircle>
      }
      title={<Trans>Create passkey</Trans>}
      description={<Trans>To continue, we’ll email you a verification code.</Trans>}
      actions={
        <>
          <Button variant="ghost" onClick={onSkip} disabled={state.status === 'sending'}>
            <Trans>Not now</Trans>
          </Button>
          <Button onClick={actions.sendCode} isLoading={state.status === 'sending'} loadingLabel={t`Sending code…`}>
            <Trans>Send code</Trans>
          </Button>
        </>
      }
    >
      {state.errorMessage && (
        <p role="alert" className="text-center text-sm text-destructive">
          {state.errorMessage}
        </p>
      )}
    </WizardStep>
  )
}
