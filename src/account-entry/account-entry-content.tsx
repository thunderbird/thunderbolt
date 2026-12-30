/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AppLogo } from '@/components/app-logo'
import { OnboardingStepHeader } from '@/components/onboarding/onboarding-step-header'
import { BackButton } from '@/components/ui/back-button'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { InputOTP, InputOTPSlots } from '@/components/ui/input-otp'
import { otpLength } from '@/lib/constants'
import { useBrandingLinks } from '@/lib/branding-selectors'
import { usePasskeyAvailable } from '@/lib/passkey'
import type { SessionEnded } from '@/lib/session-ended'
import { cn } from '@/lib/utils'
import { Trans, useLingui } from '@lingui/react/macro'
import { REGEXP_ONLY_DIGITS } from 'input-otp'
import { Fingerprint } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import type { useAccountEntryState } from './use-account-entry-state'
import { WaitlistBadge } from './waitlist-badge'
import { AccountEntryLanguagePicker } from './account-entry-language-picker'

type AccountEntryContentProps = {
  waitlist: ReturnType<typeof useAccountEntryState>
  embedded?: boolean
  submitDisabled?: boolean
  allowPasskey?: boolean
  connectionError?: string | null
  alternative?: ReactNode
  /** The server ended this device's session, so the email step says why the user is here. */
  sessionEnded?: SessionEnded | null
}

const OrDivider = () => (
  <div className="flex items-center gap-3 text-xs text-muted-foreground">
    <span className="h-px flex-1 bg-border" />
    <Trans>or</Trans>
    <span className="h-px flex-1 bg-border" />
  </div>
)

/** Shared email entry for onboarding, account sign-in, and session renewal. */
export const AccountEntryContent = ({
  waitlist,
  embedded = false,
  submitDisabled = false,
  allowPasskey = true,
  connectionError,
  alternative,
  sessionEnded,
}: AccountEntryContentProps) => {
  const { t } = useLingui()
  const links = useBrandingLinks()
  const emailDescriptionId = useId()
  const otpPromptId = useId()
  const { state, isValidEmail, actions } = waitlist
  // Named `email` so the message matches the one on the empty chat.
  const email = sessionEnded?.email

  const isVerifying = state.status === 'verifying'
  const isCodeBusy = isVerifying || state.status === 'resending'
  const passkeyAvailable = usePasskeyAvailable()
  const contentClassName = cn(
    'flex w-full flex-1 flex-col items-center justify-center gap-6',
    embedded && 'max-w-sm self-center',
  )
  const providerChoice = alternative && (
    <div className="flex w-full flex-col gap-5">
      <OrDivider />
      {alternative}
    </div>
  )

  if (state.status === 'checkEmail' || isCodeBusy) {
    return (
      <>
        {!embedded && <BackButton onClick={actions.reset} className="absolute left-6 top-6" />}

        <div className={contentClassName}>
          <OnboardingStepHeader icon={<AppLogo size={56} />} title={<Trans>Check your email</Trans>} />
          <div className="flex w-full flex-col items-center gap-4">
            <p id={otpPromptId} className="text-sm text-muted-foreground">
              <Trans>If you received a code to log in, enter it here:</Trans>
            </p>
            <InputOTP
              maxLength={otpLength}
              pattern={REGEXP_ONLY_DIGITS}
              value={state.otp}
              onChange={actions.setOtp}
              onComplete={actions.handleOtpComplete}
              disabled={isCodeBusy}
              autoFocus
              aria-labelledby={otpPromptId}
              autoComplete="one-time-code"
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
              containerClassName="w-full"
            >
              <InputOTPSlots />
            </InputOTP>

            {state.errorMessage && <p className="text-sm text-destructive">{state.errorMessage}</p>}

            <Button
              type="button"
              onClick={() => actions.handleOtpComplete(state.otp)}
              isLoading={isVerifying}
              loadingLabel={t`Verifying…`}
              disabled={isCodeBusy || state.otp.length !== otpLength}
              className="h-[var(--touch-height-xl)] w-full rounded-xl text-base"
            >
              <Trans>Continue</Trans>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={actions.handleResend}
              disabled={isCodeBusy}
              isLoading={state.status === 'resending'}
              loadingLabel={t`Sending…`}
              className="text-muted-foreground"
            >
              <Trans>Resend Email</Trans>
            </Button>
          </div>
          {providerChoice}
        </div>
      </>
    )
  }

  return (
    <div className={contentClassName}>
      <div className={cn('flex w-full flex-col items-center gap-8', embedded && 'gap-6')}>
        <div className="flex flex-col items-center gap-4 text-center">
          <AppLogo size={64} className={alternative ? '[@media(max-height:40rem)]:hidden' : undefined} />
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1 max-md:gap-x-1.5">
              <h2 className="font-heading text-2xl font-normal tracking-tight max-md:text-xl">
                {sessionEnded ? <Trans>Your session ended</Trans> : <Trans>Continue with email</Trans>}
              </h2>
              <WaitlistBadge />
            </div>
            {sessionEnded ? (
              <p id={emailDescriptionId} className="text-sm text-balance text-muted-foreground">
                {email ? (
                  <Trans>
                    You were signed in as {email}. Sign in again to keep syncing. Your chats on this device are still
                    here.
                  </Trans>
                ) : (
                  <Trans>Sign in again to keep syncing. Your chats on this device are still here.</Trans>
                )}
              </p>
            ) : (
              embedded && (
                <p id={emailDescriptionId} className="text-sm text-balance text-muted-foreground">
                  <Trans>Sign in to use built-in models and sync your chats.</Trans>
                </p>
              )
            )}
          </div>
        </div>

        <form onSubmit={actions.handleSubmit} className={cn('flex w-full flex-col gap-4', embedded && 'gap-3')}>
          <Input
            type="email"
            inputMode="email"
            placeholder={t`Email`}
            aria-label={t`Email`}
            aria-describedby={embedded || sessionEnded ? emailDescriptionId : undefined}
            value={state.email}
            onChange={(e) => actions.setEmail(e.target.value)}
            disabled={state.status === 'joining'}
            variant="filled"
            inputSize="xl"
            className={cn('w-full rounded-xl', embedded && 'px-4 text-base')}
            autoFocus
            autoComplete="email"
          />

          {state.status === 'error' && <p className="text-sm text-destructive">{state.errorMessage}</p>}
          {connectionError && (
            <p role="alert" className="text-sm text-destructive">
              {connectionError}
            </p>
          )}

          <Button
            type="submit"
            isLoading={state.status === 'joining'}
            loadingLabel={t`Sending…`}
            disabled={submitDisabled || !isValidEmail || state.passkeyPending}
            className={cn(
              'h-[var(--touch-height-xl)] w-full rounded-xl text-base',
              embedded &&
                !isValidEmail &&
                'disabled:text-brand-foreground disabled:opacity-60 disabled:[background-image:var(--gradient-brand-muted)]',
            )}
          >
            <Trans>Continue</Trans>
          </Button>

          {allowPasskey && passkeyAvailable && (
            <>
              {!alternative && <OrDivider />}

              <Button
                type="button"
                variant="outline"
                isLoading={state.passkeyPending}
                disabled={state.status === 'joining'}
                onClick={actions.handlePasskeySignIn}
                className="h-[var(--touch-height-xl)] w-full rounded-xl text-base font-medium"
              >
                <Fingerprint className="mr-2 h-4 w-4" />
                <Trans>Sign in with passkey</Trans>
              </Button>
            </>
          )}
        </form>
      </div>

      {providerChoice}

      {!embedded && (
        <div className="flex flex-col items-center gap-4">
          <p className="text-center text-xs text-muted-foreground">
            <Trans>
              By continuing, you agree to our{' '}
              <a
                href={links.termsOfService}
                target="_blank"
                rel="noopener noreferrer"
                className="underline hover:no-underline"
              >
                Terms of Service
              </a>{' '}
              and{' '}
              <a
                href={links.privacyPolicy}
                target="_blank"
                rel="noopener noreferrer"
                className="underline hover:no-underline"
              >
                Privacy Policy
              </a>
              .
            </Trans>
          </p>
          <AccountEntryLanguagePicker />
        </div>
      )}
    </div>
  )
}
