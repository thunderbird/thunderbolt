/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAppName } from '@/lib/branding-selectors'
import { Trans } from '@lingui/react/macro'
import { AlertCircle, Loader2, ShieldQuestion, Terminal } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useReducer, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { GradientCheck } from '@/components/ui/gradient-check'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth, useSignInModal, type AuthClient } from '@/contexts'
import { useAsyncAttempt } from '@/hooks/use-async-attempt'
import { useDeviceKeyTrust } from '@/hooks/use-e2ee-ready'
import { saveDeviceApprovalReturn, takeDeviceApprovalReturn } from '@/lib/device-approval-return'
import {
  approveDeviceCode,
  denyDeviceCode,
  normalizeUserCode,
  verifyDeviceCode,
  type DeviceGrantFailure,
} from '@/lib/device-grant'

type Status = 'enteringCode' | 'verifying' | 'confirming' | 'submitting' | 'approved' | 'denied' | 'failed'

type State = {
  status: Status
  userCode: string
  pendingAction: 'approve' | 'deny' | null
  error: DeviceGrantFailure | null
}

type Action =
  | { type: 'CODE_CHANGED'; userCode: string }
  | { type: 'VERIFY_STARTED'; userCode: string }
  | { type: 'SETTLED'; status: 'confirming' | 'approved' | 'denied' }
  | { type: 'SUBMIT_STARTED'; action: 'approve' | 'deny' }
  | { type: 'FAILED'; error: DeviceGrantFailure }
  | { type: 'RESET' }

const init = (initialCode: string): State => ({
  status: initialCode ? 'verifying' : 'enteringCode',
  userCode: initialCode,
  pendingAction: null,
  error: null,
})

const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'CODE_CHANGED':
      return { ...state, userCode: action.userCode }
    case 'VERIFY_STARTED':
      // Persist the canonical (normalized) code so approve/deny post exactly what was verified.
      return { ...state, status: 'verifying', userCode: action.userCode, error: null }
    case 'SETTLED':
      return { ...state, status: action.status, pendingAction: null }
    case 'SUBMIT_STARTED':
      return { ...state, status: 'submitting', pendingAction: action.action, error: null }
    case 'FAILED':
      return { ...state, status: 'failed', pendingAction: null, error: action.error }
    case 'RESET':
      return { status: 'enteringCode', userCode: '', pendingAction: null, error: null }
  }
}

/**
 * Drives the RFC 8628 approval flow: claim/verify the user code (which binds it to the
 * signed-in account), then approve or deny. Only mounts once the caller has a real account,
 * so the verify-on-mount effect always runs with a non-anonymous session.
 */
const useDeviceApproval = (authClient: AuthClient, initialCode: string) => {
  const [state, dispatch] = useReducer(reducer, initialCode, init)
  const operation = useAsyncAttempt()

  const verify = async (code: string) => {
    const attempt = operation.begin()
    if (!attempt) {
      return
    }
    dispatch({ type: 'VERIFY_STARTED', userCode: code })
    try {
      const result = await verifyDeviceCode(authClient, code)
      if (!attempt.isCurrent()) {
        return
      }
      if (!result.ok) {
        dispatch({ type: 'FAILED', error: result })
        return
      }
      dispatch({ type: 'SETTLED', status: result.status === 'pending' ? 'confirming' : result.status })
    } finally {
      attempt.finish()
    }
  }

  // The lane preserves the initial claim across Strict Mode's effect replay.
  useEffect(() => {
    if (initialCode) {
      void verify(initialCode)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the content is keyed by the URL code
  }, [initialCode])

  const submitCode = (event: FormEvent) => {
    event.preventDefault()
    const code = normalizeUserCode(state.userCode)
    if (code) {
      void verify(code)
    }
  }

  const runAction = async (action: 'approve' | 'deny') => {
    const attempt = operation.begin()
    if (!attempt) {
      return
    }
    dispatch({ type: 'SUBMIT_STARTED', action })
    try {
      const call = action === 'approve' ? approveDeviceCode : denyDeviceCode
      const result = await call(authClient, state.userCode)
      if (!attempt.isCurrent()) {
        return
      }
      if (!result.ok) {
        dispatch({ type: 'FAILED', error: result })
        return
      }
      dispatch({ type: 'SETTLED', status: action === 'approve' ? 'approved' : 'denied' })
    } finally {
      attempt.finish()
    }
  }

  return {
    state,
    setCode: (userCode: string) => dispatch({ type: 'CODE_CHANGED', userCode }),
    submitCode,
    approve: () => runAction('approve'),
    deny: () => runAction('deny'),
    reset: () => {
      operation.cancel()
      dispatch({ type: 'RESET' })
    },
  }
}

const iconWrapperClass = 'mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full'

/** Non-dismissable modal shell shared by every approval-page state. */
const ApprovalShell = ({ children }: { children: ReactNode }) => (
  <Dialog open onOpenChange={() => {}}>
    <DialogContent className="sm:max-w-md" showCloseButton={false} onPointerDownOutside={(e) => e.preventDefault()}>
      {children}
    </DialogContent>
  </Dialog>
)

const DeviceApprovalContent = ({ initialCode }: { initialCode: string }) => {
  // Signed in on this page: drop the return stash so it can't replay this request on a later landing.
  useState(takeDeviceApprovalReturn)
  const authClient = useAuth()
  const navigate = useNavigate()
  const { state, setCode, submitCode, approve, deny, reset } = useDeviceApproval(authClient, initialCode)

  const { unverified } = useDeviceKeyTrust()

  const goHome = () => navigate('/', { replace: true })
  const isSubmitting = state.status === 'submitting'

  return (
    <ApprovalShell>
      {state.status === 'verifying' && (
        <DialogHeader>
          <div className={`${iconWrapperClass} bg-brand [background-image:var(--gradient-brand)]`}>
            <Loader2 className="size-[var(--icon-size-default)] animate-spin text-brand-foreground" />
          </div>
          <DialogTitle className="text-center text-xl">
            <Trans>Checking sign-in request…</Trans>
          </DialogTitle>
          <DialogDescription className="text-center">
            <Trans>One moment while we look up the code.</Trans>
          </DialogDescription>
        </DialogHeader>
      )}

      {state.status === 'enteringCode' && (
        <form onSubmit={submitCode}>
          <DialogHeader>
            <div className={`${iconWrapperClass} bg-muted`}>
              <Terminal className="size-[var(--icon-size-default)] text-muted-foreground" />
            </div>
            <DialogTitle className="text-center text-xl">
              <Trans>Sign in to the CLI</Trans>
            </DialogTitle>
            <DialogDescription className="text-center">
              <Trans>Enter the code shown in your terminal to continue.</Trans>
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-4">
            <Label htmlFor="device-user-code">
              <Trans>Code</Trans>
            </Label>
            <Input
              id="device-user-code"
              autoFocus
              autoComplete="off"
              placeholder="ABCD-1234"
              value={state.userCode}
              onChange={(e) => setCode(e.target.value)}
              className="text-center font-mono tracking-[0.3em] uppercase"
            />
            <Button type="submit" className="mt-2 w-full" disabled={!normalizeUserCode(state.userCode)}>
              <Trans>Continue</Trans>
            </Button>
          </div>
        </form>
      )}

      {(state.status === 'confirming' || isSubmitting) && (
        <>
          <DialogHeader>
            <div className={`${iconWrapperClass} bg-brand [background-image:var(--gradient-brand)]`}>
              <ShieldQuestion className="size-[var(--icon-size-default)] text-brand-foreground" />
            </div>
            <DialogTitle className="text-center text-xl">
              <Trans>Approve CLI sign-in?</Trans>
            </DialogTitle>
            <DialogDescription className="text-center">
              <Trans>
                A device wants to sign in to your account as the Thunderbolt CLI. Only approve if you just started this
                from your own terminal.
              </Trans>
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            <div className="rounded-lg bg-muted px-4 py-2 text-center font-mono text-lg tracking-[0.3em]">
              {state.userCode}
            </div>
            <p className="text-center text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Confirm this code matches the one in your terminal.</Trans>
            </p>
            {unverified && (
              <p
                id="cli-approve-blocked"
                className="text-center text-[length:var(--font-size-sm)] text-muted-foreground"
              >
                <Trans>
                  This device can't approve sign-ins because its encryption keys couldn't be verified. Approve from a
                  device that was trusted before.
                </Trans>
              </p>
            )}
            <div className="flex w-full gap-2">
              <Button variant="outline" className="flex-1" onClick={deny} disabled={isSubmitting}>
                {state.pendingAction === 'deny' ? (
                  <Loader2 className="size-[var(--icon-size-sm)] animate-spin" />
                ) : (
                  <Trans>Deny</Trans>
                )}
              </Button>
              <Button
                className="flex-1"
                onClick={approve}
                disabled={isSubmitting || unverified}
                aria-describedby={unverified ? 'cli-approve-blocked' : undefined}
              >
                {state.pendingAction === 'approve' ? (
                  <Loader2 className="size-[var(--icon-size-sm)] animate-spin" />
                ) : (
                  <Trans>Approve</Trans>
                )}
              </Button>
            </div>
          </div>
        </>
      )}

      {state.status === 'approved' && (
        <>
          <DialogHeader>
            <GradientCheck className="mx-auto mb-4 size-12" />
            <DialogTitle className="text-center text-xl">
              <Trans>Sign-in approved</Trans>
            </DialogTitle>
            <DialogDescription className="text-center">
              <Trans>You can return to your terminal.</Trans>
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Button className="w-full" onClick={goHome}>
              <Trans>Done</Trans>
            </Button>
          </div>
        </>
      )}

      {state.status === 'denied' && (
        <>
          <DialogHeader>
            <div className={`${iconWrapperClass} bg-muted`}>
              <AlertCircle className="size-[var(--icon-size-default)] text-muted-foreground" />
            </div>
            <DialogTitle className="text-center text-xl">
              <Trans>Sign-in denied</Trans>
            </DialogTitle>
            <DialogDescription className="text-center">
              <Trans>The request was denied. You can safely close this page.</Trans>
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Button variant="outline" className="w-full" onClick={goHome}>
              <Trans>Close</Trans>
            </Button>
          </div>
        </>
      )}

      {state.status === 'failed' && state.error && (
        <>
          <DialogHeader>
            <div className={`${iconWrapperClass} bg-destructive/10`}>
              <AlertCircle className="size-[var(--icon-size-default)] text-destructive" />
            </div>
            <DialogTitle className="text-center text-xl">
              {state.error.reason === 'expired' ? <Trans>Request expired</Trans> : <Trans>Code didn't work</Trans>}
            </DialogTitle>
            <DialogDescription className="text-center">{state.error.message}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-4">
            <Button variant="outline" className="w-full" onClick={reset}>
              <Trans>Enter a different code</Trans>
            </Button>
            <Button variant="ghost" className="w-full" onClick={goHome}>
              <Trans>Close</Trans>
            </Button>
          </div>
        </>
      )}
    </ApprovalShell>
  )
}

/**
 * `/device` — device-authorization approval page (RFC 8628). The user lands here from the
 * CLI's verification link/QR (which embeds the `user_code`). Approval requires a signed-in
 * real account session. Visitors without one (signed out, anonymous) stay on this URL and sign in
 * from the modal. Never redirect them to `/`: in local mode the auth gate lets everyone through,
 * and HomeShell's return replay would send them straight back here, in a loop.
 * Lazy-loaded (off the landing path).
 */
export const DeviceApproval = () => {
  const appName = useAppName()
  const authClient = useAuth()
  const { openSignInModal } = useSignInModal()
  const { data: session, isPending } = authClient.useSession()
  const [searchParams] = useSearchParams()
  const location = useLocation()

  if (isPending) {
    return (
      <ApprovalShell>
        <DialogHeader>
          <div className={`${iconWrapperClass} bg-brand [background-image:var(--gradient-brand)]`}>
            <Loader2 className="size-[var(--icon-size-default)] animate-spin text-brand-foreground" />
          </div>
          <DialogTitle className="text-center text-xl">
            <Trans>Loading…</Trans>
          </DialogTitle>
          <DialogDescription className="text-center">
            <Trans>Checking your session.</Trans>
          </DialogDescription>
        </DialogHeader>
      </ApprovalShell>
    )
  }

  if (!session?.user || session.user.isAnonymous) {
    const signIn = () => {
      // SSO and emailed links finish sign-in on another page; HomeShell brings the user back here,
      // with the code, or to the empty code field when they typed the CLI's bare URL.
      saveDeviceApprovalReturn(`${location.pathname}${location.search}`)
      openSignInModal()
    }
    return (
      <ApprovalShell>
        <DialogHeader>
          <div className={`${iconWrapperClass} bg-muted`}>
            <Terminal className="size-[var(--icon-size-default)] text-muted-foreground" />
          </div>
          <DialogTitle className="text-center text-xl">
            <Trans>Sign in to continue</Trans>
          </DialogTitle>
          <DialogDescription className="text-center">
            <Trans>Sign in with your {appName} account to approve this CLI request.</Trans>
          </DialogDescription>
        </DialogHeader>
        <div className="py-4">
          <Button className="w-full" onClick={signIn}>
            <Trans>Sign in</Trans>
          </Button>
        </div>
      </ApprovalShell>
    )
  }

  // `key` remounts (fresh reducer + re-verify) if the URL's user_code changes while mounted,
  // so a new code can never be approved against state initialized from the previous one.
  // The session id is in the key so that a claim the server refused under a rejected session
  // runs again once the user signs in from the modal on top of this page.
  const code = normalizeUserCode(searchParams.get('user_code') ?? '')
  return <DeviceApprovalContent key={`${session.session.id}:${code}`} initialCode={code} />
}

export default DeviceApproval
