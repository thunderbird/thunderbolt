/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ResponsiveModal, ResponsiveModalContent, ResponsiveModalTitle } from '@/components/ui/responsive-modal'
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
import { declineSyncSetup } from '@/db/powersync/sync-state'
import { usePasskeyAvailable } from '@/lib/passkey'
import { GradientCircleCheck } from '@/components/ui/gradient-circle-check'
import { IconCircle } from '@/components/onboarding/icon-circle'
import { StepUpCodeDialog } from '@/components/step-up-code-dialog'
import { useYieldToMigration } from '@/hooks/use-yield-to-migration'
import { useYieldToStoredKeys } from '@/hooks/use-yield-to-stored-keys'
import { ArrowLeft, Loader2, Lock, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'

type SyncSetupModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onComplete: () => void
  onCloseAutoFocus?: (event: Event) => void
}

/**
 * Multi-step wizard for sync/encryption setup.
 *
 * Flow: intro → detecting (auto) → (first-device-setup → recovery-key-display | approval-waiting)
 * → passkey-enroll (optional, only while the account has no passkey slot)
 */
export const SyncSetupModal = ({ open, onOpenChange, onComplete, onCloseAutoFocus }: SyncSetupModalProps) => {
  const { t } = useLingui()
  const setup = useSyncSetup()
  const httpClient = useHttpClient()
  const passkeyAvailable = usePasskeyAvailable()
  // The passkey step is offered once per account: only while no slot exists yet.
  const shouldOfferPasskey = (passkeySlotCredentialId: string | null) => passkeyAvailable && !passkeySlotCredentialId
  const canUnlockWithPasskey = passkeyAvailable && !!setup.passkeySlotCredentialId
  const hasCompletedRef = useRef(false)

  // Reset wizard state when modal opens (not on close — avoids step flash during close animation)
  const prevOpen = useRef(false)
  if (open && !prevOpen.current) {
    setup.reset()
    hasCompletedRef.current = false
  }
  prevOpen.current = open

  // Closing mid-enrollment would hide its result, success or failure.
  const [isPasskeyEnrolling, setIsPasskeyEnrolling] = useState(false)
  const isRecoveryKeyStep = setup.step === 'recovery-key-display'
  const canDismiss = !isRecoveryKeyStep && !setup.isLoading && !isPasskeyEnrolling

  // Stable identity so the yield listener isn't torn down and re-added every render.
  const completeAndClose = useCallback(() => {
    if (hasCompletedRef.current) {
      return
    }
    hasCompletedRef.current = true
    // This device's keys just changed (or arrived unverified): surfaces that read
    // key trust on mount, such as Preferences under this wizard, read it again.
    dispatchE2eeProvisioningSettled()
    onComplete()
    onOpenChange(false)
  }, [onComplete, onOpenChange])

  // Only one recovery-phrase surface at a time: if the init-time migration lands
  // while this wizard is open, the wizard steps aside instead of stacking under
  // the migration dialog. It COMPLETES rather than merely closing — the migration
  // provisioned this device's keys, which is exactly what the wizard was opened
  // to do, so cancelling here would drop the user's request to enable sync and
  // flip the toggle back off. See `useYieldToMigration`.
  useYieldToMigration({
    open,
    isShowingOwnRecoveryKey: isRecoveryKeyStep,
    onYield: completeAndClose,
  })

  // Another tab's approval or recovery already provisioned this device.
  useYieldToStoredKeys({ idle: open && setup.step === 'intro', onYield: completeAndClose })

  // Callers acting right after detection pass the slot they just detected; the
  // others run in a later render, where state already holds it.
  const showSuccess = (passkeySlotCredentialId = setup.passkeySlotCredentialId) => {
    if (shouldOfferPasskey(passkeySlotCredentialId)) {
      setup.goToPasskeyEnroll('complete')
      return
    }
    setup.completeSetup()
  }

  const handleFirstDeviceDone = () => {
    if (shouldOfferPasskey(setup.passkeySlotCredentialId)) {
      setup.goToPasskeyEnroll('close')
      return
    }
    completeAndClose()
  }

  const handlePasskeyStepDone = () => {
    if (setup.afterPasskey === 'close') {
      completeAndClose()
      return
    }
    setup.completeSetup()
  }

  const handleUnlockWithPasskey = async () => {
    if (await setup.unlockWithPasskey()) {
      setup.completeSetup()
    }
  }

  const handleContinueIntro = async () => {
    const { outcome, passkeySlotCredentialId } = await setup.continueIntro()
    if (outcome === 'already-trusted') {
      showSuccess(passkeySlotCredentialId)
    }
  }

  const handleContinueFirstDeviceSetup = async () => {
    await setup.continueFirstDeviceSetup()
  }

  const handleApprovalContinue = async () => {
    const success = await setup.confirmApproval()
    if (success) {
      showSuccess()
    }
  }

  const handleRevoked = () => {
    // The HttpClient has already turned the 403 into the revocation reset; just get out of its way.
    onOpenChange(false)
  }

  const handleDenied = () => {
    setup.deviceDenied()
  }

  const stepsAfterRegistration: readonly string[] = [
    'detecting',
    'approval-waiting',
    'recovery-key-entry',
    'recovery-step-up',
    'denied',
  ]

  const handleClose = () => {
    // Cancel pending state on server when closing after device was registered
    if (stepsAfterRegistration.includes(setup.step)) {
      cancelPending(httpClient).catch(() => {})
    }
    // Even a failed recovery can leave the unverified marker behind.
    dispatchE2eeProvisioningSettled()
    onOpenChange(false)
    void declineSyncSetup()
  }

  useApprovalPolling({
    // Paused while a passkey unlock (or a manual check) is in flight, so no new poll
    // starts staging keys alongside it. A check already in flight still finishes;
    // it can only stage the same account's keys.
    enabled: open && setup.step === 'approval-waiting' && !setup.isLoading,
    checkApproval: () => checkApprovalAndUnwrap(httpClient),
    onApproved: () => showSuccess(),
    onRevoked: handleRevoked,
    onDenied: handleDenied,
    onVerificationFailed: setup.approvalVerificationFailed,
    onError: setup.approvalCheckFailed,
  })

  const handleRecoveryKeySubmit = async () => {
    // A v1 phrase moves on to the code step or the new-phrase step instead.
    if ((await setup.submitRecoveryKey()) !== 'recovered') {
      return
    }
    // A phrase minted before the continuity seal leaves this device unverified,
    // and an unverified device can't enroll a passkey.
    if (setup.legacyRecoveryPhrase) {
      setup.completeSetup()
      return
    }
    showSuccess()
  }

  return (
    <ResponsiveModal
      open={open}
      onCloseAutoFocus={onCloseAutoFocus}
      onOpenChange={(isOpen) => {
        if (!isOpen && canDismiss) {
          // The device already holds the keys on both steps, so dismissing finishes setup.
          if (setup.step === 'setup-complete' || setup.step === 'passkey-enroll') {
            completeAndClose()
          } else {
            handleClose()
          }
        }
      }}
      className="sm:min-h-0 sm:h-auto"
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
      {(setup.step === 'recovery-key-entry' || setup.step === 'recovery-step-up') && (
        <button
          type="button"
          onClick={setup.chooseAdditionalDevice}
          disabled={setup.isLoading}
          className="absolute left-4 top-4 flex h-[var(--touch-height-sm)] w-[var(--touch-height-sm)] cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="size-[var(--icon-size-default)]" />
          <span className="sr-only">
            <Trans>Go back</Trans>
          </span>
        </button>
      )}

      <ResponsiveModalContent>
        {setup.step === 'intro' && <IntroStep onContinue={handleContinueIntro} isLoading={setup.isLoading} />}

        {setup.step === 'detecting' && (
          <DetectingStep isLoading={setup.isLoading} error={setup.error} onRetry={handleContinueIntro} />
        )}

        {setup.step === 'first-device-setup' && (
          <FirstDeviceSetupStep
            onContinue={handleContinueFirstDeviceSetup}
            isLoading={setup.isLoading}
            error={setup.error}
          />
        )}

        {setup.step === 'recovery-key-display' && (
          <RecoveryKeyDisplayStep
            recoveryKey={setup.recoveryKey}
            onDone={handleFirstDeviceDone}
            title={setup.migratedRecoveryKey ? t`Save your new recovery phrase` : undefined}
            description={
              setup.migratedRecoveryKey
                ? t`Your encryption was upgraded and a new 24-word recovery phrase was generated. Write it down in order and store it somewhere safe. This phrase won't be shown again.`
                : undefined
            }
          />
        )}

        {setup.step === 'approval-waiting' && (
          <ApprovalWaitingStep
            fingerprint={setup.approvalFingerprint}
            error={setup.approvalError}
            onContinue={handleApprovalContinue}
            onUseRecoveryKey={setup.goToRecoveryKeyEntry}
            onUnlockWithPasskey={canUnlockWithPasskey ? handleUnlockWithPasskey : undefined}
            isLoading={setup.isLoading}
          />
        )}

        {setup.step === 'passkey-enroll' && (
          <PasskeyEnrollStep unlocksSync onDone={handlePasskeyStepDone} onBusyChange={setIsPasskeyEnrolling} />
        )}

        {(setup.step === 'recovery-key-entry' || setup.step === 'recovery-step-up') && (
          <RecoveryKeyEntryStep
            value={setup.recoveryKeyInput}
            error={setup.recoveryKeyError}
            onChange={setup.setRecoveryKeyInput}
            onSubmit={handleRecoveryKeySubmit}
            isLoading={setup.isLoading}
            legacyPhraseWarning={setup.legacyRecoveryPhrase}
          />
        )}

        {/* A v1 phrase upgrades the account from this untrusted device, which
            the server allows only with the code emailed to the account. */}
        <StepUpCodeDialog
          open={setup.step === 'recovery-step-up'}
          otp={setup.stepUpOtp}
          isBusy={setup.isLoading}
          error={setup.stepUpError}
          description={t`We sent an 8-digit code to your account email. Enter it to generate your new recovery phrase.`}
          submitLabel={t`Generate new phrase`}
          submitLoadingLabel={t`Generating…`}
          submitOnComplete
          onOtpChange={setup.setStepUpOtp}
          onResend={setup.resendRecoveryStepUp}
          onSubmit={setup.submitRecoveryStepUp}
          onCancel={setup.cancelRecoveryStepUp}
        />

        {setup.step === 'denied' && <DeniedStep onRetry={setup.reset} />}

        {setup.step === 'setup-complete' && <SetupCompleteStep onDone={completeAndClose} />}
      </ResponsiveModalContent>
    </ResponsiveModal>
  )
}

// =============================================================================
// Intro step
// =============================================================================

const IntroStep = ({ onContinue, isLoading }: { onContinue: () => void; isLoading: boolean }) => (
  <div className="w-full flex flex-col">
    <div className="text-center space-y-4">
      <IconCircle>
        <ShieldCheck className="w-8 h-8 text-primary" />
      </IconCircle>
      <h2 className="text-2xl font-bold">
        <Trans>Set up sync</Trans>
      </h2>
      <p className="text-muted-foreground">
        <Trans>
          Keep your data in sync across all your devices. Everything is encrypted end-to-end. Only your devices can read
          your data.
        </Trans>
      </p>
    </div>

    <div className="pt-5">
      <Button className="w-full" onClick={onContinue} disabled={isLoading}>
        {isLoading ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            <Trans>Setting up…</Trans>
          </>
        ) : (
          <Trans>Continue</Trans>
        )}
      </Button>
    </div>
  </div>
)

// =============================================================================
// Detecting step — auto-detects via server, shows spinner or error
// =============================================================================

type DetectingStepProps = {
  isLoading: boolean
  error: string | null
  onRetry: () => void
}

const DetectingStep = ({ isLoading, error, onRetry }: DetectingStepProps) => (
  <div className="w-full flex flex-col">
    <div className="text-center space-y-4">
      {isLoading && (
        <>
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-muted-foreground" />
          <h2 className="text-2xl font-bold">
            <Trans>Setting up encryption…</Trans>
          </h2>
          <p className="text-muted-foreground">
            <Trans>Registering this device and detecting your account status.</Trans>
          </p>
        </>
      )}
      {error && (
        <>
          <h2 className="text-2xl font-bold">
            <Trans>Something went wrong</Trans>
          </h2>
          <p className="text-sm text-destructive">{error}</p>
          <div className="pt-2">
            <Button onClick={onRetry}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        </>
      )}
    </div>
  </div>
)

// =============================================================================
// First device setup step — explanation before key generation
// =============================================================================

type FirstDeviceSetupStepProps = {
  onContinue: () => void
  isLoading: boolean
  error: string | null
}

const FirstDeviceSetupStep = ({ onContinue, isLoading, error }: FirstDeviceSetupStepProps) => (
  <div className="w-full flex flex-col">
    <div className="text-center space-y-4">
      <IconCircle>
        <Lock className="w-8 h-8 text-primary" />
      </IconCircle>
      <h2 className="text-2xl font-bold">
        <Trans>First device setup</Trans>
      </h2>
      <p className="text-muted-foreground">
        <Trans>
          This is the first device on your account. We&apos;ll create an encryption key to protect your data and give
          you a recovery key to keep safe.
        </Trans>
      </p>
      <p className="text-sm font-medium text-warning">
        <Trans>
          Please store your recovery key somewhere safe. You&apos;ll need it to access your data if you ever lose all
          your devices.
        </Trans>
      </p>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>

    <div className="pt-5">
      <Button className="w-full" onClick={onContinue} disabled={isLoading}>
        {isLoading ? (
          <>
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            <Trans>Generating keys…</Trans>
          </>
        ) : (
          <Trans>Continue</Trans>
        )}
      </Button>
    </div>
  </div>
)

// =============================================================================
// Setup complete step — success confirmation for additional device flows
// =============================================================================

const DeniedStep = ({ onRetry }: { onRetry: () => void }) => (
  <div className="w-full flex flex-col">
    <div className="text-center space-y-4">
      <IconCircle>
        <ShieldAlert className="w-8 h-8 text-destructive" />
      </IconCircle>
      <h2 className="text-2xl font-bold">
        <Trans>Request denied</Trans>
      </h2>
      <p className="text-muted-foreground">
        <Trans>
          Your request to sync this device was denied by another device. You can try again or close this dialog.
        </Trans>
      </p>
    </div>

    <div className="pt-5">
      <Button className="w-full" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  </div>
)

// =============================================================================
// Setup complete step — success confirmation for additional device flows
// =============================================================================

const SetupCompleteStep = ({ onDone }: { onDone: () => void }) => (
  <div className="w-full flex flex-col">
    <div className="text-center space-y-4">
      <GradientCircleCheck className="mx-auto h-12 w-12" />
      <h2 className="text-2xl font-bold">
        <Trans>You&apos;re all set!</Trans>
      </h2>
      <p className="text-muted-foreground">
        <Trans>This device has been approved and sync is now enabled across your devices.</Trans>
      </p>
    </div>

    <div className="pt-5">
      <Button className="w-full" onClick={onDone}>
        <Trans>Done</Trans>
      </Button>
    </div>
  </div>
)
