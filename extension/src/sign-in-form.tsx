/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import logoSrc from './assets/logo.svg'
import { useSignInState } from './use-sign-in-state'

type SignInFormProps = { onSignedIn: (token: string) => void }

const inputClass =
  'h-9 w-full rounded-lg border border-input bg-transparent px-3 outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-border-strong dark:bg-input'
const buttonClass =
  'h-9 w-full rounded-lg bg-primary px-3 font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50'
const linkClass = 'w-full text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline'

export const SignInForm = ({ onSignedIn }: SignInFormProps) => {
  const { state, handleSubmit, setEmail, setCode, restart } = useSignInState(onSignedIn)

  return (
    <div className="m-auto flex w-full max-w-72 flex-col items-center gap-6 p-4">
      <img src={logoSrc} alt="" className="size-12" />
      {state.step === 'waitlisted' ? (
        <div className="space-y-3 text-center">
          <h1 className="font-heading text-2xl font-medium">You’re on the waitlist</h1>
          <p className="text-muted-foreground">You can sign in with {state.email} once it’s approved.</p>
          <button type="button" className={linkClass} onClick={restart}>
            Use a different email
          </button>
        </div>
      ) : (
        <form className="w-full space-y-3" onSubmit={handleSubmit}>
          <div className="space-y-1 text-center">
            <h1 className="font-heading text-2xl font-medium">Sign in to Thunderbolt</h1>
            <p className="text-muted-foreground">
              {state.step === 'email' ? 'We’ll email you a sign-in code.' : `Enter the code we sent to ${state.email}.`}
            </p>
          </div>
          {state.step === 'email' ? (
            <input
              className={inputClass}
              type="email"
              aria-label="Email"
              placeholder="you@example.com"
              autoFocus
              required
              value={state.email}
              onChange={(event) => setEmail(event.target.value)}
            />
          ) : (
            <input
              className={`${inputClass} text-center tracking-[0.3em]`}
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label="Sign-in code"
              placeholder="8-digit code"
              autoFocus
              required
              value={state.code}
              onChange={(event) => setCode(event.target.value)}
            />
          )}
          {state.error && <p className="text-center text-destructive">{state.error}</p>}
          <button type="submit" className={buttonClass} disabled={state.isPending}>
            {state.step === 'email' ? 'Email me a code' : 'Sign in'}
          </button>
          {state.step === 'code' && (
            <button type="button" className={linkClass} onClick={restart}>
              Use a different email
            </button>
          )}
        </form>
      )}
    </div>
  )
}
