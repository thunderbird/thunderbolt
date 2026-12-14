/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ResponsiveModal, ResponsiveModalTitle } from '@/components/ui/responsive-modal'
import { Button } from '@/components/ui/button'
import { useSyncSetup } from '@/hooks/use-sync-setup'
import { useApprovalPolling } from '@/hooks/use-approval-polling'
import { checkApprovalAndUnwrap } from '@/services/encryption'
import { cancelPending } from '@/api/encryption'
import { useHttpClient } from '@/contexts'
import { RecoveryKeyDisplayStep } from './recovery-key-display-step'
import { ApprovalWaitingStep } from './approval-waiting-step'
import { RecoveryKeyEntryStep } from './recovery-key-entry-step'
import { PasskeyEnrollStep } from './passkey-enroll-step'
import { dispatchE2eeProvisioningSettled } from '@/hooks/use-e2ee-ready'
import { usePasskeyAvailable } from '@/lib/passkey'
import { GradientCircleCheck } from '@/components/ui/gradient-circle-check'
import { IconCircle } from '@/components/onboarding/icon-circle'
import { useYieldToMigration } from '@/hooks/use-yield-to-migration'
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { StepIndicators } from '@/components/onboarding/step-indicators'
import { WizardStep } from '@/components/ui/wizard-step'

type SyncSetupModalProps = {
  open: boolean
  /** Keep the wizard's frame in place while the local keyring is checked. */
  checking?: boolean
  onOpenChange: (open: boolean) => void
  /** Enables sync; resolving shows confirmation, without closing the modal. */
  onComplete: () => void | Promise<void>
  onCloseAutoFocus?: (event: Event) => void
}

/**
 * Multi-step wizard for sync/encryption setup.
 *
 * Existing accounts enter device approval directly; first devices confirm setup and save a phrase.
 * Both paths lead through optional passkey enrollment to confirmation.
 * Network work stays on the current screen; only the state machine chooses the next screen.
 */
export const SyncSetupModal = ({
  open,
  checking = false,
  onOpenChange,
  onComplete,
  onCloseAutoFocus,
}: SyncSetupModalProps) => {
  const { t } = useLingui()
  const setup = useSyncSetup({ active: open, prepareOnOpen: !checking, onComplete })
  const httpClient = useHttpClient()
  const passkeyAvailable = usePasskeyAvailable()
  const canUnlockWithPasskey = passkeyAvailable && !!setup.passkeySlotCredentialId
  const hasYieldedRef = useRef(false)

  // Reset wizard state when modal opens (not on close — avoids step flash during close animation)
  const prevOpen = useRef(false)
  if (open && !prevOpen.current) {
    setup.reset()
    hasYieldedRef.current = false
  }
  prevOpen.current = open

  // Closing mid-enrollment would hide its result, success or failure.
  const [isPasskeyEnrolling, setIsPasskeyEnrolling] = useState(false)
  const [isClosing, setIsClosing] = useState(false)
  const isRecoveryKeyStep = setup.step === 'recovery-key-display'
  const preparing = checking || (setup.step === 'intro' && !setup.entryChecked)
  const canDismiss =
    !preparing &&
    !isClosing &&
    !isRecoveryKeyStep &&
    setup.step !== 'passkey-enroll' &&
    !setup.isLoading &&
    !isPasskeyEnrolling
  const { completeMigration } = setup
  const yieldToMigration = useCallback(async () => {
    if (hasYieldedRef.current) {
      return
    }
    hasYieldedRef.current = true
    await completeMigration()
    onOpenChange(false)
  }, [completeMigration, onOpenChange])

  // Only one recovery-phrase surface at a time: if the init-time migration lands
  // while this wizard is open, the wizard steps aside instead of stacking under
  // the migration dialog. It COMPLETES rather than merely closing — the migration
  // provisioned this device's keys, which is exactly what the wizard was opened
  // to do, so cancelling here would drop the user's request to enable sync and
  // flip the toggle back off. See `useYieldToMigration`.
  useYieldToMigration({
    open,
    isShowingOwnRecoveryKey: isRecoveryKeyStep,
    onYield: yieldToMigration,
  })

  const handleRevoked = () => {
    // The HttpClient has already turned the 403 into the revocation reset; just get out of its way.
    onOpenChange(false)
  }

  const handleDenied = () => {
    setup.deviceDenied()
  }

  const stepsAfterRegistration: readonly string[] = ['intro', 'approval-waiting', 'recovery-key-entry', 'denied']

  const handleClose = async () => {
    setIsClosing(true)
    // Finish cancelling before allowing another enrollment to open.
    if (setup.approvalFingerprint && stepsAfterRegistration.includes(setup.step)) {
      await cancelPending(httpClient).catch(() => {})
    }
    setIsClosing(false)
    dispatchE2eeProvisioningSettled()
    onOpenChange(false)
  }

  useApprovalPolling({
    // Paused while a passkey unlock (or a manual check) is in flight, so no new poll
    // starts staging keys alongside it. A check already in flight still finishes;
    // it can only stage the same account's keys.
    enabled: open && setup.step === 'approval-waiting' && !setup.isLoading,
    checkApproval: () => checkApprovalAndUnwrap(httpClient),
    onApproved: setup.approvalReceived,
    onRevoked: handleRevoked,
    onDenied: handleDenied,
    onVerificationFailed: setup.approvalVerificationFailed,
    onError: setup.approvalCheckFailed,
  })

  const phase = setup.step === 'setup-complete' ? 2 : 1

  return (
    <ResponsiveModal
      open={open}
      onCloseAutoFocus={onCloseAutoFocus}
      onOpenChange={(isOpen) => {
        if (!isOpen && canDismiss) {
          if (setup.step === 'setup-complete') {
            onOpenChange(false)
          } else {
            handleClose()
          }
        }
      }}
      className="overflow-hidden p-0 md:h-[650px] md:min-h-0 md:max-h-[calc(100dvh-2rem)] sm:max-w-lg"
      showCloseButton={canDismiss}
      onInteractOutside={(e) => {
        if (!canDismiss) {
          e.preventDefault()
        }
      }}
      onEscapeKeyDown={(e) => {
        if (!canDismiss) {
          e.preventDefault()
        }
      }}
    >
      <ResponsiveModalTitle className="sr-only">
        <Trans>Set up encrypted sync</Trans>
      </ResponsiveModalTitle>
      {preparing ? (
        <div
          className="flex min-h-0 flex-1 items-center justify-center"
          role="status"
          aria-label={t`Preparing sync setup`}
        >
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <>
          <div
            role="progressbar"
            aria-label={t`Sync setup progress`}
            aria-valuemin={1}
            aria-valuemax={2}
            aria-valuenow={phase}
            className="shrink-0 px-6 pb-2 pt-8 max-md:pt-2"
          >
            <StepIndicators currentStep={phase} totalSteps={2} />
          </div>

          {setup.error && (
            <p role="alert" className="shrink-0 px-6 pt-2 text-center text-sm text-destructive">
              {setup.error}
            </p>
          )}
          {setup.step === 'intro' && <IntroStep onContinue={setup.continueIntro} isLoading={setup.isLoading} />}

          {setup.step === 'recovery-key-display' && (
            <RecoveryKeyDisplayStep
              recoveryKey={setup.recoveryKey}
              onDone={setup.acknowledgeRecoveryKey}
              isLoading={setup.isLoading}
              layout="wizard"
            />
          )}

          {setup.step === 'approval-waiting' && (
            <ApprovalWaitingStep
              fingerprint={setup.approvalFingerprint}
              error={setup.approvalError}
              onContinue={setup.confirmApproval}
              onUseRecoveryKey={setup.goToRecoveryKeyEntry}
              onBack={handleClose}
              onUnlockWithPasskey={canUnlockWithPasskey ? setup.unlockWithPasskey : undefined}
              isLoading={setup.isLoading || isClosing}
            />
          )}

          {setup.step === 'passkey-enroll' && (
            <PasskeyEnrollStep
              unlocksSync
              onDone={setup.completeSetup}
              isFinishing={setup.isLoading}
              onBusyChange={setIsPasskeyEnrolling}
              layout="wizard"
            />
          )}

          {setup.step === 'recovery-key-entry' && (
            <RecoveryKeyEntryStep
              value={setup.recoveryKeyInput}
              error={setup.recoveryKeyError}
              onChange={setup.setRecoveryKeyInput}
              onSubmit={setup.submitRecoveryKey}
              onBack={setup.chooseAdditionalDevice}
              isLoading={setup.isLoading}
              legacyPhraseWarning={setup.legacyRecoveryPhrase}
            />
          )}

          {setup.step === 'denied' && <DeniedStep onRetry={setup.reset} />}

          {setup.step === 'setup-complete' && <SetupCompleteStep onDone={() => onOpenChange(false)} />}
        </>
      )}
    </ResponsiveModal>
  )
}

const IntroStep = ({ onContinue, isLoading }: { onContinue: () => void; isLoading: boolean }) => (
  <WizardStep
    icon={
      <IconCircle>
        <ShieldCheck className="size-8 text-primary" />
      </IconCircle>
    }
    title={<Trans>Set up sync</Trans>}
    description={
      <Trans>
        We'll secure your data with end-to-end encryption and connect this device. You'll save a recovery phrase if this
        is your first device.
      </Trans>
    }
    actions={
      <Button onClick={onContinue} isLoading={isLoading} className="min-w-32">
        <Trans>Continue</Trans>
      </Button>
    }
  />
)

const DeniedStep = ({ onRetry }: { onRetry: () => void }) => (
  <WizardStep
    icon={
      <IconCircle>
        <ShieldAlert className="size-8 text-destructive" />
      </IconCircle>
    }
    title={<Trans>Request denied</Trans>}
    description={
      <Trans>
        Your request to sync this device was denied by another device. You can try again or close this dialog.
      </Trans>
    }
    actions={
      <Button onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    }
  />
)

const SetupCompleteStep = ({ onDone }: { onDone: () => void }) => (
  <WizardStep
    icon={<GradientCircleCheck className="size-12" />}
    title={<Trans>Sync is on</Trans>}
    description={<Trans>Your data is encrypted and ready to sync across your devices.</Trans>}
    actions={
      <Button onClick={onDone}>
        <Trans>Done</Trans>
      </Button>
    }
  />
)
