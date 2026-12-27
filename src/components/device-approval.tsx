/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useAppName } from '@/lib/branding-selectors'
import { Trans } from '@lingui/react/macro'
import { AlertCircle, Loader2, ShieldQuestion, Terminal } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { GradientCheck } from '@/components/ui/gradient-check'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth, useSignInModal, type AuthClient } from '@/contexts'
import { useAsyncAttempt } from '@/hooks/use-async-attempt'
import { useDeviceKeyTrust } from '@/hooks/use-e2ee-ready'
import { signInSuccessEvent } from '@/hooks/use-credential-events'
import { clearDeviceApprovalReturn, saveDeviceApprovalReturn } from '@/lib/device-approval-return'
import {
  approveDeviceCode,
  denyDeviceCode,
  normalizeUserCode,
  verifyDeviceCode,
  type ActionResult,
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
  }
}

type PageHandlers = {
  onSessionRejected: () => void
  onSessionChanged: () => void
  /** Puts `code` in the URL, or removes it when empty. The new URL remounts the content. */
  onUrlCodeChange: (code: string) => void
  /** The request was approved or denied, so its code is spent. */
  onSettled: (code: string) => void
}

/**
 * Drives the RFC 8628 approval flow: claim/verify the user code (which binds it to the
 * signed-in account), then approve or deny. Only mounts once the caller has a real account,
 * so the verify-on-mount effect always runs with a non-anonymous session.
 */
const useDeviceApproval = (
  authClient: AuthClient,
  initialCode: string,
  { onSessionRejected, onSessionChanged, onUrlCodeChange, onSettled }: PageHandlers,
) => {
  const [state, dispatch] = useReducer(reducer, initialCode, init)
  const operation = useAsyncAttempt()

  const settle = (status: 'confirming' | 'approved' | 'denied', code: string) => {
    if (status !== 'confirming') {
      onSettled(code)
    }
    dispatch({ type: 'SETTLED', status })
  }

  // A lost session says nothing about the code, so the page signs in or claims again instead of failing.
  const fail = (failure: Extract<ActionResult, { ok: false }>) => {
    if (failure.reason === 'sessionRejected') {
      onSessionRejected()
      return
    }
    if (failure.reason === 'sessionChanged') {
      onSessionChanged()
      return
    }
    dispatch({ type: 'FAILED', error: failure })
  }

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
        fail(result)
        return
      }
      settle(result.status === 'pending' ? 'confirming' : result.status, code)
    } finally {
      attempt.finish()
    }
  }

  // The lane preserves the initial claim across Strict Mode's effect replay.
  useEffect(() => {
    if (initialCode) {
      void verify(initialCode)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the content is keyed by the session id, the URL code and `reclaims`
  }, [initialCode])

  const submitCode = (event: FormEvent) => {
    event.preventDefault()
    const code = normalizeUserCode(state.userCode)
    if (!code) {
      return
    }
    // The form shows only on the bare page, which the user is leaving: its stash would bring them back to an empty form.
    clearDeviceApprovalReturn('')
    // In the URL, the code survives a remount after a lost session and reaches the return stash.
    // The URL change remounts this content, which then claims the code.
    onUrlCodeChange(code)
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
        fail(result)
        return
      }
      settle(action === 'approve' ? 'approved' : 'denied', state.userCode)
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
    // Also used after a rate-limited approve or deny: claiming again brings back the prompt, and the user repeats the action.
    claimAgain: () => void verify(state.userCode),
    // Drops the code from the URL and the stash too, so a reload or HomeShell can't claim the discarded code again.
    enterDifferentCode: () => {
      clearDeviceApprovalReturn(state.userCode)
      onUrlCodeChange('')
    },
  }
}

const iconWrapperClass = 'mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full'

/**
 * Non-dismissable modal shell shared by every approval-page state. Closed while the sign-in
 * or sync modal is open: whichever modal mounts last covers the other, and this page can mount after it.
 */
const ApprovalShell = ({ children }: { children: ReactNode }) => {
  const { isSignInModalOpen, syncSetupActive } = useSignInModal()
  return (
    <Dialog open={!isSignInModalOpen && !syncSetupActive} onOpenChange={() => {}}>
      <DialogContent className="sm:max-w-md" showCloseButton={false} onPointerDownOutside={(e) => e.preventDefault()}>
        {children}
      </DialogContent>
    </Dialog>
  )
}

const FailureTitle = ({ reason }: { reason: DeviceGrantFailure['reason'] }) => {
  if (reason === 'expired') {
    return <Trans>Request expired</Trans>
  }
  if (reason === 'rateLimited') {
    return <Trans>Too many requests</Trans>
  }
  return <Trans>Code didn't work</Trans>
}

type DeviceApprovalContentProps = PageHandlers & {
  initialCode: string
}

const DeviceApprovalContent = ({ initialCode, ...pageHandlers }: DeviceApprovalContentProps) => {
  const authClient = useAuth()
  const navigate = useNavigate()
  const { isSignInModalOpen } = useSignInModal()
  const { state, setCode, submitCode, approve, deny, claimAgain, enterDifferentCode } = useDeviceApproval(
    authClient,
    initialCode,
    pageHandlers,
  )

  // Signed in on this page, so a stash for this request would only reopen it on a later landing.
  // While sign-in is open the stash stays: the page saved it for that sign-in, which can finish on another page.
  // A background tab keeps it too: a magic link opened in a new tab reloads this tab before the user continues to `/` there.
  const clearReturn = useEffectEvent(() => {
    if (!isSignInModalOpen && document.hasFocus()) {
      clearDeviceApprovalReturn(initialCode)
    }
  })
  // Legitimate effect: it writes to localStorage once, when the content mounts.
  useEffect(() => {
    clearReturn()
  }, [])

  const { unverified } = useDeviceKeyTrust()

  // A stash for the request the user leaves (saved when sign-in opened over a failure) would make HomeShell reopen it.
  const goHome = () => {
    clearDeviceApprovalReturn(state.userCode)
    navigate('/', { replace: true })
  }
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
              <FailureTitle reason={state.error.reason} />
            </DialogTitle>
            <DialogDescription className="text-center">{state.error.message}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-4">
            {state.error.reason === 'rateLimited' ? (
              <Button variant="outline" className="w-full" onClick={claimAgain}>
                <Trans>Try again</Trans>
              </Button>
            ) : (
              <Button variant="outline" className="w-full" onClick={enterDifferentCode}>
                <Trans>Enter a different code</Trans>
              </Button>
            )}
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
  const { openSignInModal, isSignInModalOpen } = useSignInModal()
  const { data: session, isPending } = authClient.useSession()
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const returnUrl = `${location.pathname}${location.search}`
  const code = normalizeUserCode(searchParams.get('user_code') ?? '')
  // The session a claim, approve or deny call came back 401 for. The client can still hold it
  // (seeded from the session cache), so without this the approval would keep offering it.
  const [rejectedSessionId, setRejectedSessionId] = useState<string | null>(null)
  // Bumped when a call's token changed mid-flight and a token is still held. That token can
  // belong to the same session, so the content remounts and claims the code again under it.
  const [reclaims, setReclaims] = useState(0)
  // The code this page approved or denied. Sign-in can still open over the result, and a stash
  // saved then would send the user back to a spent code.
  const settledCode = useRef<string | null>(null)

  // Sign-in opens here from the button below or from a session expiry. SSO and emailed links
  // finish it on another page, and HomeShell brings the user back here, with the code, or to
  // the empty code field when they opened the CLI's bare URL and entered no code. One expiry
  // can open sign-in in several approval tabs, so only the focused tab saves and a background
  // one can't swap in its own code. Legitimate effect: it writes to localStorage and listens
  // for window focus.
  useEffect(() => {
    if (!isSignInModalOpen) {
      return
    }
    const save = () => {
      if (settledCode.current !== code) {
        saveDeviceApprovalReturn(returnUrl)
      }
    }
    if (document.hasFocus()) {
      save()
    }
    window.addEventListener('focus', save)
    return () => window.removeEventListener('focus', save)
  }, [isSignInModalOpen, returnUrl, code])

  // Continue on the sign-in modal's welcome step finished sign-in here, so the stash saved for it
  // is no longer needed. The session can arrive while the modal is open, which the content's
  // mount-time clear skips. A dismissal clears nothing: it can come before a sign-in that finishes
  // elsewhere (a magic link opened later, the waitlist redirect), which still needs the stash.
  // Legitimate effect: it listens for a window event.
  useEffect(() => {
    const clear = () => clearDeviceApprovalReturn(code)
    window.addEventListener(signInSuccessEvent, clear)
    return () => window.removeEventListener(signInSuccessEvent, clear)
  }, [code])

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

  const needsSignIn = !session?.user || session.user.isAnonymous || session.session.id === rejectedSessionId
  if (needsSignIn) {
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
          <Button className="w-full" onClick={openSignInModal}>
            <Trans>Sign in</Trans>
          </Button>
        </div>
      </ApprovalShell>
    )
  }

  // `key` remounts (fresh reducer + re-verify) if the URL's user_code changes while mounted,
  // so a new code can never be approved against state initialized from the previous one.
  // The session id is in the key so that a new sign-in claims the code again. A code typed on
  // the bare page goes into the URL too, so it survives those remounts.
  const sessionId = session.session.id
  return (
    <DeviceApprovalContent
      key={`${sessionId}:${code}:${reclaims}`}
      initialCode={code}
      onSessionRejected={() => setRejectedSessionId(sessionId)}
      onSessionChanged={() => setReclaims((count) => count + 1)}
      onUrlCodeChange={(urlCode) => setSearchParams(urlCode ? { user_code: urlCode } : {}, { replace: true })}
      onSettled={(spentCode) => {
        settledCode.current = spentCode
        clearDeviceApprovalReturn(spentCode)
      }}
    />
  )
}

export default DeviceApproval
