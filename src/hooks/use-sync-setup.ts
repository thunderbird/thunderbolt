/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { i18n } from '@/i18n'
import { msg } from '@lingui/core/macro'
import { useEffect, useEffectEvent, useReducer, useRef } from 'react'
import { setSyncEnabled } from '@/db/powersync/sync-state'
import { dispatchE2eeProvisioningSettled } from './use-e2ee-ready'
import { useAsyncAttempt } from './use-async-attempt'
import { getEncryptionErrorMessage } from '@/lib/encryption-error-message'
import { EncryptedSyncUnsupportedError } from '@/lib/encrypted-sync-support'
import { captureKeyStorageLifetime, getEncryptionOperationSignal } from '@/crypto/key-storage-lifetime'
import { createEncryptionOperationClient, EncryptionRequestTimeoutError } from '@/services/encryption-request'
import { HttpError } from '@/lib/http'
import { useHttpClient } from '@/contexts'
import { ValidationError } from '@/crypto'
import { DeviceApprovalError } from '@shared/sync/crypto/errors'
import {
  registerThisDevice,
  getThisDeviceApprovalFingerprint,
  completeFirstDeviceSetup,
  checkApprovalAndUnwrap,
  recoverWithKey,
  unlockWithPasskey as unlockWithPasskeySlot,
  ensureV2Encryption,
  PasskeyContinuityError,
  requestV1RecoveryCode,
  StepUpVerificationError,
  V1UpgradeRaceError,
  type RecoverResult,
} from '@/services/encryption'
import { kdfSaltRequiresContinuity } from '@/crypto/kdf-salt'
import { getPasskeyPrfOutput, isPasskeyCancellation, usePasskeyAvailable } from '@/lib/passkey'
import { fetchEncryptionMetadataOrNull } from '@/api/encryption'
import type { EncryptionMetadataResponse } from '@shared/e2ee-types'

type SyncSetupStep =
  | 'intro'
  | 'recovery-key-display'
  | 'approval-waiting'
  | 'recovery-key-entry'
  | 'recovery-step-up'
  | 'denied'
  | 'passkey-enroll'
  | 'setup-complete'

type IntroOutcome = 'first-device' | 'migrated' | 'already-trusted' | 'additional-device' | 'error'

type SyncSetupState = {
  entryChecked: boolean
  step: SyncSetupStep
  /** Credential id of the account's passkey slot, from the metadata read at detection; null when none. */
  passkeySlotCredentialId: string | null
  /** The account's phrase predates the continuity seal (untagged `kdf_salt`), so recovery is unverified. */
  legacyRecoveryPhrase: boolean
  recoveryKey: string
  /** The shown phrase came from upgrading the account, so the old one stopped working. */
  migratedRecoveryKey: boolean
  recoveryKeyInput: string
  recoveryKeyError: string | null
  stepUpOtp: string
  stepUpError: string | null
  approvalError: string | null
  registered: boolean
  approvalFingerprint: string
  isLoading: boolean
  error: string | null
}

type SyncSetupAction =
  | { type: 'SET_APPROVAL_FINGERPRINT'; payload: string }
  | { type: 'CONTINUE_INTRO' }
  | { type: 'DEVICE_REGISTERED' }
  | { type: 'ENTRY_READY' }
  | { type: 'DETECTED_ADDITIONAL_DEVICE' }
  | { type: 'RETURN_TO_APPROVAL' }
  | { type: 'SET_RECOVERY_KEY'; payload: string }
  | { type: 'SET_MIGRATED_RECOVERY_KEY'; payload: string }
  | { type: 'GO_TO_RECOVERY_STEP_UP' }
  | { type: 'SET_STEP_UP_OTP'; payload: string }
  | { type: 'SET_STEP_UP_ERROR'; payload: string }
  | { type: 'STEP_UP_CODE_REJECTED'; payload: string }
  | { type: 'CANCEL_RECOVERY_STEP_UP' }
  | { type: 'GO_TO_RECOVERY_KEY_ENTRY' }
  | { type: 'SET_RECOVERY_KEY_INPUT'; payload: string }
  | { type: 'SET_RECOVERY_KEY_ERROR'; payload: string | null }
  | { type: 'SET_APPROVAL_ERROR'; payload: string | null }
  | { type: 'START_LOADING' }
  | { type: 'STOP_LOADING' }
  | { type: 'SET_ERROR'; payload: string }
  | { type: 'CLEAR_ERROR' }
  | { type: 'SETUP_COMPLETE' }
  | { type: 'DEVICE_DENIED' }
  | { type: 'SET_PASSKEY_SLOT'; payload: string | null }
  | { type: 'SET_LEGACY_RECOVERY_PHRASE'; payload: boolean }
  | { type: 'GO_TO_PASSKEY_ENROLL' }
  | { type: 'RESET' }

export const initialState: SyncSetupState = {
  entryChecked: false,
  step: 'intro',
  passkeySlotCredentialId: null,
  legacyRecoveryPhrase: false,
  recoveryKey: '',
  migratedRecoveryKey: false,
  recoveryKeyInput: '',
  recoveryKeyError: null,
  stepUpOtp: '',
  stepUpError: null,
  approvalError: null,
  registered: false,
  approvalFingerprint: '',
  isLoading: false,
  error: null,
}

export const reducer = (state: SyncSetupState, action: SyncSetupAction): SyncSetupState => {
  // Once ready, late polling results cannot return the wizard to an earlier screen.
  if (state.step === 'setup-complete' && action.type !== 'RESET') {
    return state
  }
  switch (action.type) {
    case 'DEVICE_REGISTERED':
      return { ...state, registered: true }
    case 'ENTRY_READY':
      return { ...state, entryChecked: true, isLoading: false }
    case 'SET_APPROVAL_FINGERPRINT':
      return { ...state, approvalFingerprint: action.payload }
    case 'CONTINUE_INTRO':
      return { ...state, isLoading: true, error: null }
    case 'DETECTED_ADDITIONAL_DEVICE':
      return { ...state, step: 'approval-waiting', isLoading: false }
    case 'RETURN_TO_APPROVAL':
      return state.isLoading ? state : { ...state, step: 'approval-waiting' }
    case 'SET_RECOVERY_KEY':
      return { ...state, recoveryKey: action.payload, step: 'recovery-key-display', isLoading: false }
    case 'SET_MIGRATED_RECOVERY_KEY':
      return {
        ...state,
        recoveryKey: action.payload,
        migratedRecoveryKey: true,
        step: 'recovery-key-display',
        isLoading: false,
      }
    case 'GO_TO_RECOVERY_STEP_UP':
      return { ...state, step: 'recovery-step-up', stepUpOtp: '', stepUpError: null, isLoading: false }
    case 'SET_STEP_UP_OTP':
      return { ...state, stepUpOtp: action.payload, stepUpError: null }
    case 'SET_STEP_UP_ERROR':
      return { ...state, stepUpError: action.payload, isLoading: false }
    // Clear the code so the next click cannot spend another attempt on it.
    case 'STEP_UP_CODE_REJECTED':
      return { ...state, stepUpOtp: '', stepUpError: action.payload, isLoading: false }
    case 'CANCEL_RECOVERY_STEP_UP':
      return state.isLoading ? state : { ...state, step: 'recovery-key-entry' }
    case 'GO_TO_RECOVERY_KEY_ENTRY':
      if (state.isLoading) {
        return state
      }
      return { ...state, step: 'recovery-key-entry', recoveryKeyInput: '', recoveryKeyError: null }
    case 'SET_RECOVERY_KEY_INPUT':
      return { ...state, recoveryKeyInput: action.payload, recoveryKeyError: null }
    case 'SET_RECOVERY_KEY_ERROR':
      return { ...state, recoveryKeyError: action.payload, isLoading: false }
    case 'SET_APPROVAL_ERROR':
      return { ...state, approvalError: action.payload, isLoading: false }
    case 'START_LOADING':
      return { ...state, isLoading: true, error: null }
    case 'STOP_LOADING':
      return { ...state, isLoading: false }
    case 'SET_ERROR':
      return { ...state, error: action.payload, isLoading: false }
    case 'CLEAR_ERROR':
      return { ...state, error: null }
    case 'SETUP_COMPLETE':
      return { ...state, step: 'setup-complete', recoveryKey: '', recoveryKeyInput: '', isLoading: false }
    case 'DEVICE_DENIED':
      return { ...state, step: 'denied', isLoading: false }
    case 'SET_PASSKEY_SLOT':
      return { ...state, passkeySlotCredentialId: action.payload }
    case 'SET_LEGACY_RECOVERY_PHRASE':
      return { ...state, legacyRecoveryPhrase: action.payload }
    case 'GO_TO_PASSKEY_ENROLL':
      return { ...state, step: 'passkey-enroll', recoveryKey: '', isLoading: false }
    case 'RESET':
      return initialState
    default:
      return state
  }
}

/**
 * Classify the account's server-side encryption state from its metadata:
 * - `none` — no metadata (404): fresh account, this is the first device
 * - `v1` — legacy pre-hierarchy account (`scheme_version === 1`): routes into
 *   the seamless v1→v2 migration (never a reset)
 * - `v2` — current key hierarchy: normal additional-device / follower flow
 */
export const classifyEncryptionMetadata = (metadata: EncryptionMetadataResponse | null): 'none' | 'v1' | 'v2' => {
  if (!metadata) {
    return 'none'
  }
  return metadata.scheme_version === 1 ? 'v1' : 'v2'
}

const stepUpCodeRejectedMessage = msg`That code is invalid or expired. Check your email and try again.`
const stepUpCodeRequestFailedMessage = msg`Failed to send the verification code`
const stepUpCodeThrottledMessage = msg`A code was just sent. Wait a moment and try again.`
const stepUpCodeResendFailedMessage = msg`Couldn’t send a new code. Your previous code may no longer work — request another.`

/** The code request answers 429 while a code it sent moments ago is still valid. */
const isStepUpThrottled = (err: unknown): boolean => err instanceof HttpError && err.response.status === 429

/** What a recovery attempt led to: done, the new-phrase step, the code step, or an error on screen. */
type RecoverySubmitOutcome = 'recovered' | 'migrated' | 'step-up' | 'failed'

/** Collapse a typed phrase to lowercase words separated by single spaces. */
const normalizeRecoveryPhrase = (input: string): string => input.trim().toLowerCase().replace(/\s+/g, ' ')

/** Log failures the user can't fix by retyping; a wrong phrase, code or lost race is expected. */
const logUnexpectedRecoveryFailure = (err: unknown): void => {
  if (err instanceof ValidationError || err instanceof StepUpVerificationError || err instanceof V1UpgradeRaceError) {
    return
  }
  console.error('Recovery failed:', err)
}

/** Localized copy for a failed recovery; never an internal error message for a refused request. */
const describeRecoveryFailure = (err: unknown): string => {
  if (err instanceof ValidationError) {
    return i18n._(msg`Invalid recovery phrase. Please check that all words are correct and in the right order.`)
  }
  if (err instanceof V1UpgradeRaceError) {
    return i18n._(
      msg`This account was just upgraded on another device, so this recovery phrase no longer works. Approve this device from that device or use its new recovery phrase.`,
    )
  }
  if (err instanceof HttpError) {
    return i18n._(msg`Recovery failed`)
  }
  return getEncryptionErrorMessage(err, i18n._(msg`Recovery failed`))
}

const approvalUnverifiedMessage = msg`Couldn't verify this device's approval. Select Check now to try again, or choose another option below.`

/**
 * What the waiting screen says when an approval check fails. A timeout and an unsupported runtime
 * keep their own localized copy; anything else gets retry guidance, never an internal message.
 */
const describeApprovalFailure = (error: Error): string =>
  error instanceof EncryptionRequestTimeoutError || error instanceof EncryptedSyncUnsupportedError
    ? getEncryptionErrorMessage(error, i18n._(approvalUnverifiedMessage))
    : i18n._(approvalUnverifiedMessage)

/**
 * Options for one mounted sync-setup attempt.
 */
type UseSyncSetupOptions = {
  active?: boolean
  prepareOnOpen?: boolean
  /** Enable the connection before publishing the final confirmation; never closes the wizard. */
  onComplete?: () => void | Promise<void>
}

/** Own registration, key setup, passkey routing, and sync activation as a single state machine. */
export const useSyncSetup = ({
  active = true,
  prepareOnOpen = false,
  onComplete = () => setSyncEnabled(true),
}: UseSyncSetupOptions = {}) => {
  const { t } = useLingui()
  const httpClient = useHttpClient()
  const readMetadata = () =>
    fetchEncryptionMetadataOrNull(
      createEncryptionOperationClient(httpClient, getEncryptionOperationSignal(), captureKeyStorageLifetime()),
    )
  const [state, dispatch] = useReducer(reducer, initialState)
  const operation = useAsyncAttempt()
  const passkeyAvailable = usePasskeyAvailable()
  const hasEnabledSync = useRef(false)
  const isActive = useRef(active)
  isActive.current = active

  /** Admit one operation synchronously; only its current attempt may publish UI transitions. */
  const runOperation = async <T>(
    fallback: T,
    run: (update: (action: SyncSetupAction) => void, isCurrent: () => boolean) => Promise<T>,
  ): Promise<T> => {
    const attempt = isActive.current ? operation.begin() : null
    if (!attempt) {
      return fallback
    }
    const isCurrent = () => isActive.current && attempt.isCurrent()
    const update = (action: SyncSetupAction) => {
      if (isCurrent()) {
        dispatch(action)
      }
    }
    try {
      const result = await run(update, isCurrent)
      return isCurrent() ? result : fallback
    } finally {
      attempt.finish()
    }
  }

  /** Polling must not override a manual operation before React cleans up its subscription. */
  const updateWhileIdle = (action: SyncSetupAction) => {
    const attempt = isActive.current ? operation.begin() : null
    if (!attempt) {
      return
    }
    dispatch(action)
    attempt.finish()
  }

  /** Enable sync exactly once, keeping the current step visible until it is ready. */
  const finishSetup = async (update: (action: SyncSetupAction) => void, isCurrent: () => boolean) => {
    if (!isCurrent()) {
      return
    }
    update({ type: 'START_LOADING' })
    if (!hasEnabledSync.current) {
      await onComplete()
      if (!isCurrent()) {
        return
      }
      hasEnabledSync.current = true
      dispatchE2eeProvisioningSettled()
    }
    update({ type: 'SETUP_COMPLETE' })
  }

  /** Choose the next visible step once, without briefly publishing success before a passkey offer. */
  const keysReady = async (
    update: (action: SyncSetupAction) => void,
    isCurrent: () => boolean,
    credentialId = state.passkeySlotCredentialId,
    allowPasskey = true,
  ) => {
    if (!isCurrent()) {
      return
    }
    if (allowPasskey && passkeyAvailable && !credentialId) {
      update({ type: 'GO_TO_PASSKEY_ENROLL' })
      return
    }
    await finishSetup(update, isCurrent)
  }

  /** Bootstrap in the same operation as registration, so no intermediate setup screen can paint. */
  const bootstrap = async (update: (action: SyncSetupAction) => void): Promise<IntroOutcome> => {
    try {
      const recoveryKey = await completeFirstDeviceSetup(httpClient)
      update({ type: 'SET_RECOVERY_KEY', payload: recoveryKey })
      return 'first-device'
    } catch (err) {
      // A second device may have bootstrapped the account while this one was registering.
      if (err instanceof HttpError && err.response.status === 403) {
        try {
          if (await readMetadata()) {
            update({ type: 'DETECTED_ADDITIONAL_DEVICE' })
            return 'additional-device'
          }
        } catch {
          update({ type: 'SET_ERROR', payload: t`Couldn't check sync setup. Please try again.` })
          return 'error'
        }
      }
      update({ type: 'SET_ERROR', payload: getEncryptionErrorMessage(err, t`Failed to set up encryption`) })
      return 'error'
    }
  }

  /**
   * Register this device and route the wizard. Also returns the account's passkey
   * slot as just detected, because a caller acting on the result in the same tick
   * would otherwise read the slot from the render before detection ran.
   */
  const continueIntro = () =>
    runOperation<{ outcome: IntroOutcome; passkeySlotCredentialId: string | null }>(
      { outcome: 'error', passkeySlotCredentialId: null },
      async (update, isCurrent) => {
        update({ type: 'CONTINUE_INTRO' })

        try {
          await registerThisDevice(httpClient)
          if (!isCurrent()) {
            return { outcome: 'error', passkeySlotCredentialId: null }
          }
          update({ type: 'DEVICE_REGISTERED' })
          update({ type: 'SET_APPROVAL_FINGERPRINT', payload: await getThisDeviceApprovalFingerprint() })
          const metadata = await readMetadata()
          if (!isCurrent()) {
            return { outcome: 'error', passkeySlotCredentialId: null }
          }
          const passkeySlotCredentialId = metadata?.passkey_credential_id ?? null
          const done = (outcome: IntroOutcome) => ({ outcome, passkeySlotCredentialId })
          update({ type: 'SET_PASSKEY_SLOT', payload: passkeySlotCredentialId })
          update({
            type: 'SET_LEGACY_RECOVERY_PHRASE',
            payload: metadata?.kdf_salt != null && !kdfSaltRequiresContinuity(metadata.kdf_salt),
          })
          const accountState = classifyEncryptionMetadata(metadata)

          if (accountState === 'none') {
            // No server-side encryption yet — this device bootstraps it.
            return done(await bootstrap(update))
          }

          // v1 or v2 account: the idempotent migrator/follower dispatcher decides
          // whether this device migrates (v1 + holds the legacy CK), follows (v2 or
          // an already-migrated account), or must wait for approval. A v1 account
          // routes into the seamless migration — never a reset.
          const result = await ensureV2Encryption(httpClient).catch((error) => {
            if (error instanceof DeviceApprovalError && error.reason === 'recipient-unverified') {
              approvalVerificationFailed(update)
              return { outcome: 'awaiting-approval' } as const
            }
            throw error
          })
          switch (result.outcome) {
            case 'migrated':
              update({ type: 'SET_RECOVERY_KEY', payload: result.recoveryKey })
              return done('migrated')
            case 'followed':
            case 'already-v2':
              await keysReady(update, isCurrent, passkeySlotCredentialId)
              return done('already-trusted')
            case 'awaiting-approval':
            case 'not-applicable':
              update({ type: 'DETECTED_ADDITIONAL_DEVICE' })
              return done('additional-device')
          }
        } catch (err) {
          const message = getEncryptionErrorMessage(err, t`Failed to register device`)
          update({ type: 'SET_ERROR', payload: message })
          return { outcome: 'error', passkeySlotCredentialId: null }
        }
      },
    )

  /** Existing accounts enter approval directly; new accounts consent before minting keys. */
  const prepareEntry = async () => {
    const hasEncryption = await runOperation(false, async (update) => {
      update({ type: 'START_LOADING' })
      try {
        const metadata = await readMetadata()
        if (metadata) {
          return true
        }
        update({ type: 'ENTRY_READY' })
      } catch (error) {
        update({ type: 'ENTRY_READY' })
        update({
          type: 'SET_ERROR',
          payload: getEncryptionErrorMessage(error, t`Couldn't prepare sync setup. Please try again.`),
        })
      }
      return false
    })
    if (hasEncryption) {
      await continueIntro()
      updateWhileIdle({ type: 'ENTRY_READY' })
    }
  }
  const prepare = useEffectEvent(prepareEntry)
  const shouldPrepare = active && prepareOnOpen && !state.entryChecked && state.step === 'intro' && !state.error
  useEffect(() => {
    if (!shouldPrepare) {
      return
    }
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        void prepare()
      }
    })
    return () => {
      cancelled = true
    }
  }, [shouldPrepare])

  const goToRecoveryKeyEntry = () => dispatch({ type: 'GO_TO_RECOVERY_KEY_ENTRY' })
  const chooseAdditionalDevice = () => dispatch({ type: 'RETURN_TO_APPROVAL' })

  const setRecoveryKeyInput = (value: string) => dispatch({ type: 'SET_RECOVERY_KEY_INPUT', payload: value })

  /** Route a finished recovery: an upgrade shows the new phrase; anything else carries on. */
  const settleRecovery = async (
    result: RecoverResult,
    update: (action: SyncSetupAction) => void,
    isCurrent: () => boolean,
  ): Promise<RecoverySubmitOutcome> => {
    switch (result.outcome) {
      case 'migrated':
        update({ type: 'SET_MIGRATED_RECOVERY_KEY', payload: result.recoveryKey })
        return 'migrated'
      case 'recovered':
        await keysReady(update, isCurrent, state.passkeySlotCredentialId, !state.legacyRecoveryPhrase)
        return 'recovered'
      case 'step-up-required':
        update({ type: 'GO_TO_RECOVERY_STEP_UP' })
        return 'step-up'
    }
  }

  const submitRecoveryKey = () =>
    runOperation<RecoverySubmitOutcome>('failed', async (update, isCurrent) => {
      const normalized = normalizeRecoveryPhrase(state.recoveryKeyInput)
      const wordCount = normalized ? normalized.split(' ').length : 0

      if (wordCount !== 24) {
        update({
          type: 'SET_RECOVERY_KEY_ERROR',
          payload: i18n._(msg`Recovery phrase must be 24 words (you entered ${wordCount}).`),
        })
        return 'failed'
      }

      update({ type: 'START_LOADING' })

      try {
        const result = await recoverWithKey(httpClient, normalized)
        if (result.outcome !== 'step-up-required') {
          return await settleRecovery(result, update, isCurrent)
        }
      } catch (err) {
        logUnexpectedRecoveryFailure(err)
        update({ type: 'SET_RECOVERY_KEY_ERROR', payload: describeRecoveryFailure(err) })
        return 'failed'
      }
      // A v1 phrase checked out locally; upgrading the account from this
      // untrusted device also needs the code emailed to the account.
      // The wizard may have closed meanwhile; don't email a code nobody will enter.
      if (!isCurrent()) {
        return 'failed'
      }
      // On a 429 a code sent moments ago is still in the inbox, so go enter it.
      try {
        await requestV1RecoveryCode(httpClient, normalized)
      } catch (err) {
        if (!isStepUpThrottled(err)) {
          logUnexpectedRecoveryFailure(err)
          const message =
            err instanceof V1UpgradeRaceError ? describeRecoveryFailure(err) : i18n._(stepUpCodeRequestFailedMessage)
          update({ type: 'SET_RECOVERY_KEY_ERROR', payload: message })
          return 'failed'
        }
      }
      update({ type: 'GO_TO_RECOVERY_STEP_UP' })
      return 'step-up'
    })

  /** Finish a v1-phrase recovery with the emailed code, upgrading the account from this device. */
  const submitRecoveryStepUp = () =>
    runOperation<RecoverySubmitOutcome>('failed', async (update, isCurrent) => {
      update({ type: 'START_LOADING' })
      try {
        const result = await recoverWithKey(httpClient, normalizeRecoveryPhrase(state.recoveryKeyInput), {
          stepUpOtp: state.stepUpOtp,
        })
        return await settleRecovery(result, update, isCurrent)
      } catch (err) {
        if (err instanceof StepUpVerificationError) {
          update({ type: 'STEP_UP_CODE_REJECTED', payload: i18n._(stepUpCodeRejectedMessage) })
          return 'failed'
        }
        logUnexpectedRecoveryFailure(err)
        update({ type: 'SET_STEP_UP_ERROR', payload: describeRecoveryFailure(err) })
        return 'failed'
      }
    })

  /** Email a fresh step-up code, which replaces the old one, so the box starts empty. */
  const resendRecoveryStepUp = () =>
    runOperation<void>(undefined, async (update) => {
      update({ type: 'START_LOADING' })
      try {
        await requestV1RecoveryCode(httpClient, normalizeRecoveryPhrase(state.recoveryKeyInput))
        update({ type: 'GO_TO_RECOVERY_STEP_UP' })
      } catch (err) {
        if (isStepUpThrottled(err)) {
          update({ type: 'SET_STEP_UP_ERROR', payload: i18n._(stepUpCodeThrottledMessage) })
          return
        }
        logUnexpectedRecoveryFailure(err)
        const message =
          err instanceof V1UpgradeRaceError ? describeRecoveryFailure(err) : i18n._(stepUpCodeResendFailedMessage)
        update({ type: 'SET_STEP_UP_ERROR', payload: message })
      }
    })

  const setStepUpOtp = (otp: string) => dispatch({ type: 'SET_STEP_UP_OTP', payload: otp })
  const cancelRecoveryStepUp = () => dispatch({ type: 'CANCEL_RECOVERY_STEP_UP' })

  const approvalVerificationFailed = (update: (action: SyncSetupAction) => void = updateWhileIdle) =>
    update({ type: 'SET_APPROVAL_ERROR', payload: i18n._(approvalUnverifiedMessage) })

  /** The automatic check keeps failing: say so as the manual check would, which also offers Check now. */
  const approvalCheckFailed = (error: Error) =>
    updateWhileIdle({ type: 'SET_APPROVAL_ERROR', payload: describeApprovalFailure(error) })

  const confirmApproval = () =>
    runOperation(false, async (update, isCurrent) => {
      update({ type: 'START_LOADING' })

      try {
        const approved = await checkApprovalAndUnwrap(httpClient)
        if (!approved) {
          update({
            type: 'SET_APPROVAL_ERROR',
            payload: i18n._(msg`This device has not been approved yet. Please approve it from a trusted device first.`),
          })
          return false
        }
        await keysReady(update, isCurrent)
        return true
      } catch (err) {
        if (err instanceof HttpError && err.response.status === 422) {
          update({ type: 'DEVICE_DENIED' })
          return false
        }
        if (err instanceof DeviceApprovalError && err.reason === 'recipient-unverified') {
          approvalVerificationFailed(update)
          return false
        }
        // A fixed line, like the other approval failures: the error itself may carry key material.
        console.error('Failed to check device approval.')
        update({
          type: 'SET_APPROVAL_ERROR',
          payload: err instanceof Error ? describeApprovalFailure(err) : i18n._(approvalUnverifiedMessage),
        })
        return false
      }
    })

  /**
   * Unlock this device with the account's passkey instead of waiting for
   * approval. Returns true once the device holds the keys.
   */
  const unlockWithPasskey = () =>
    runOperation(false, async (update, isCurrent) => {
      const credentialId = state.passkeySlotCredentialId
      if (!credentialId) {
        return false
      }
      update({ type: 'START_LOADING' })
      try {
        const prfOutput = await getPasskeyPrfOutput(credentialId)
        if (!isCurrent()) {
          return false
        }
        if (!prfOutput) {
          update({ type: 'SET_APPROVAL_ERROR', payload: i18n._(msg`This passkey can't unlock sync on this device.`) })
          return false
        }
        await unlockWithPasskeySlot(httpClient, { credentialId, prfOutput })
        await finishSetup(update, isCurrent)
        return true
      } catch (err) {
        if (isPasskeyCancellation(err)) {
          update({ type: 'STOP_LOADING' })
          return false
        }
        console.error('Passkey unlock failed:', err)
        const message =
          err instanceof PasskeyContinuityError
            ? i18n._(
                msg`This passkey unlocked keys that don't belong to your account, so nothing was changed on this device.`,
              )
            : err instanceof ValidationError
              ? i18n._(msg`This passkey can't unlock sync for this account.`)
              : i18n._(msg`Couldn't unlock sync with your passkey. Please try again.`)
        update({ type: 'SET_APPROVAL_ERROR', payload: message })
        return false
      }
    })

  const acknowledgeRecoveryKey = () =>
    runOperation(undefined, async (update, isCurrent) => {
      try {
        await keysReady(update, isCurrent)
      } catch (err) {
        update({
          type: 'SET_ERROR',
          payload: getEncryptionErrorMessage(err, t`Couldn't enable sync. Please try again.`),
        })
      }
    })

  const approvalReceived = () => {
    if (state.step !== 'approval-waiting') {
      return
    }
    return acknowledgeRecoveryKey()
  }

  const completeSetup = () =>
    runOperation(false, async (update, isCurrent) => {
      try {
        await finishSetup(update, isCurrent)
        return true
      } catch (err) {
        update({
          type: 'SET_ERROR',
          payload: getEncryptionErrorMessage(err, t`Couldn't enable sync. Please try again.`),
        })
        return false
      }
    })
  // A headless migration owns the new phrase and supersedes any in-flight wizard operation.
  const completeMigration = () => {
    operation.cancel()
    dispatch({ type: 'ENTRY_READY' })
    return completeSetup()
  }
  const deviceDenied = () => updateWhileIdle({ type: 'DEVICE_DENIED' })
  const reset = () => {
    operation.cancel()
    hasEnabledSync.current = false
    dispatch({ type: 'RESET' })
  }

  return {
    ...state,
    continueIntro,
    goToRecoveryKeyEntry,
    chooseAdditionalDevice,
    setRecoveryKeyInput,
    submitRecoveryKey,
    submitRecoveryStepUp,
    resendRecoveryStepUp,
    setStepUpOtp,
    cancelRecoveryStepUp,
    confirmApproval,
    approvalVerificationFailed,
    approvalCheckFailed,
    unlockWithPasskey,
    acknowledgeRecoveryKey,
    approvalReceived,
    completeSetup,
    completeMigration,
    deviceDenied,
    reset,
  }
}
