/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

import { SignInModal } from '@/components/sign-in-modal'
import { SyncSetupModal } from '@/components/sync-setup/sync-setup-modal'
import { useAuth } from '@/contexts/auth-context'
import { isSyncEnabled, setSyncEnabled } from '@/db/powersync/sync-state'
import { hasAccountKey, needsSyncSetupWizard } from '@/db/encryption'
import { showSignInModalEvent, signInSuccessEvent, takePendingSignInRequest } from '@/hooks/use-credential-events'
import { captureAuthRequestLifetime } from '@/lib/auth-token'
import { isSsoMode } from '@/lib/auth-mode'
import { isPrPreview } from '@/lib/platform'
import { trackEvent } from '@/lib/posthog'
import { getLocalSetting } from '@/stores/local-settings-store'
import { setSyncSetupPending, useSyncSetupStore } from '@/stores/sync-setup-store'

type SignInModalContextValue = {
  openSignInModal: () => void
  syncSetupActive: boolean
  /** Pages close their own modal dialog while this is true: Radix stacks modals in mount order, so a later one would cover the sign-in modal. */
  isSignInModalOpen: boolean
}

export type ReEnrollmentCheckDeps = {
  /** Session has resolved AND a user is present. */
  isSignedIn: boolean
  syncEnabled: () => boolean
  syncRequested?: boolean
  /** The full wizard rule: the device lacks its AK or any wrapped DEK. Used when setup was asked for. */
  needsWizard: () => Promise<boolean>
  /** The device cannot sync because it holds no Account Key. Used for the standing prompt. */
  keyless: () => Promise<boolean>
}

/**
 * Whether an already signed-in session must be pushed back through the sync
 * setup wizard because this device can no longer decrypt what it is syncing.
 *
 * A successful sign-in requests setup even when sync was off. Otherwise,
 * `syncEnabled` prevents nagging devices
 * that deliberately keep sync off (a missing keyring is not a problem until
 * something is replicating), and without `isSignedIn` the wizard's calls would
 * fire unauthenticated against a stale local sync preference.
 *
 * The standing prompt asks only whether the device can sync (`keyless`): one that kept its AK
 * connects and restores its wrapped DEKs itself, and dismissing the wizard cannot turn sync off for
 * it, so prompting would repeat on every launch. A sign-in that asked for setup wants the full
 * wizard (`needsWizard`).
 */
export const shouldPromptReEnrollment = async ({
  isSignedIn,
  syncEnabled,
  syncRequested = false,
  needsWizard,
  keyless,
}: ReEnrollmentCheckDeps): Promise<boolean> => {
  if (!isSignedIn || (!syncRequested && !syncEnabled())) {
    return false
  }
  return syncRequested ? needsWizard() : keyless()
}

const SignInModalContext = createContext<SignInModalContextValue | null>(null)

export const useSignInModal = () => {
  const context = useContext(SignInModalContext)
  if (!context) {
    throw new Error('useSignInModal must be used within SignInModalProvider')
  }
  return context
}

type SignInModalProviderProps = {
  children: ReactNode
}

// A successful sign-in can briefly leave the previous (empty or anonymous) session
// in the store. Bound that transition even when a refresh never settles.
const useSessionLookupTimeout = (waiting: boolean) => {
  const [timedOut, setTimedOut] = useState(false)
  if (!waiting && timedOut) {
    setTimedOut(false)
  }
  useEffect(() => {
    if (!waiting) {
      return
    }
    const timer = setTimeout(() => setTimedOut(true), 15_000)
    return () => clearTimeout(timer)
  }, [waiting])
  return timedOut
}

export const SignInModalProvider = ({ children }: SignInModalProviderProps) => {
  const [signInOpen, setSignInOpen] = useState(false)
  const [syncSetupOpen, setSyncSetupOpen] = useState(false)
  // True when the modal was opened by session expiry: dismissing should boot the user to the
  // unauthenticated route.
  const dismissRedirectsToLoggedOutRef = useRef(false)

  const openSignInModal = () => setSignInOpen(true)

  const {
    data: session,
    isPending: sessionPending,
    isRefetching,
    error: sessionError,
    refetch,
  } = useAuth().useSession()
  const isSignedIn = !sessionPending && !!session?.user && !session.user.isAnonymous
  const syncSetupPending = useSyncSetupStore((state) => state.pending)
  const syncSetupActive = syncSetupPending || syncSetupOpen
  const waitingForSession = syncSetupPending && !isSignedIn
  const lookupTimedOut = useSessionLookupTimeout(waitingForSession)
  const lookupFailed = waitingForSession && (lookupTimedOut || (!sessionPending && !isRefetching && !!sessionError))
  if (syncSetupActive && signInOpen) {
    setSignInOpen(false)
    dismissRedirectsToLoggedOutRef.current = false
  }

  useEffect(() => {
    const show = () => {
      dismissRedirectsToLoggedOutRef.current = true
      setSyncSetupOpen(false)
      setSyncSetupPending(false)
      setSignInOpen(true)
    }
    const handler = () => {
      takePendingSignInRequest()
      show()
    }
    window.addEventListener(showSignInModalEvent, handler)
    // The credentials listener runs above the gate that mounts this provider, so its request can come first.
    if (takePendingSignInRequest()) {
      show()
    }
    return () => window.removeEventListener(showSignInModalEvent, handler)
  }, [])

  // Async key-store readiness belongs to the authenticated session, so redirects and
  // embedded sign-in forms get the same setup flow as the sign-in modal.
  useEffect(() => {
    if (!isSignedIn) {
      return
    }
    let cancelled = false
    const isCurrentAuth = captureAuthRequestLifetime()
    const check = async () => {
      try {
        if (!syncSetupPending && !isSyncEnabled()) {
          return
        }
        if (syncSetupPending) {
          window.dispatchEvent(new CustomEvent(signInSuccessEvent))
        }
        const needed = await shouldPromptReEnrollment({
          isSignedIn,
          syncEnabled: isSyncEnabled,
          syncRequested: syncSetupPending,
          needsWizard: needsSyncSetupWizard,
          keyless: async () => !(await hasAccountKey()),
        })
        if (cancelled || !isCurrentAuth()) {
          return
        }
        if (needed) {
          setSyncSetupOpen(true)
        } else if (syncSetupPending && !isSyncEnabled()) {
          await setSyncEnabled(true)
          trackEvent('settings_sync_enabled')
        }
        if (syncSetupPending && !cancelled && isCurrentAuth()) {
          setSyncSetupPending(false)
        }
      } catch (error) {
        console.warn('[sync-setup] Encryption-readiness check failed:', error)
        if (!cancelled && isCurrentAuth()) {
          setSyncSetupOpen(true)
          setSyncSetupPending(false)
        }
      }
    }
    void check()
    return () => {
      cancelled = true
    }
  }, [isSignedIn, session?.user.id, syncSetupPending])

  const handleOpenChange = (open: boolean) => {
    setSignInOpen(open)
    if (open || !dismissRedirectsToLoggedOutRef.current) {
      return
    }
    dismissRedirectsToLoggedOutRef.current = false
    const shouldBypassWaitlist = import.meta.env.VITE_BYPASS_WAITLIST === 'true' || isPrPreview()
    if (shouldBypassWaitlist || getLocalSetting('localMode')) {
      return
    }
    window.location.replace(isSsoMode() ? '/sso-redirect' : '/sign-in')
  }

  const handleSignInSuccess = () => {
    dismissRedirectsToLoggedOutRef.current = false
    setSignInOpen(false)
  }

  const handleSyncSetupComplete = async () => {
    await setSyncEnabled(true)
    trackEvent('settings_sync_enabled')
  }

  return (
    <SignInModalContext.Provider value={{ openSignInModal, syncSetupActive, isSignInModalOpen: signInOpen }}>
      {children}
      {syncSetupActive && (
        <div data-testid="sync-setup-backdrop" aria-hidden="true" className="fixed inset-0 z-40 bg-background" />
      )}
      {!syncSetupActive && (
        <SignInModal open={signInOpen} onOpenChange={handleOpenChange} onSuccess={handleSignInSuccess} />
      )}
      <SyncSetupModal
        open={syncSetupActive}
        checking={syncSetupPending && !syncSetupOpen}
        onRetrySession={lookupFailed ? () => void refetch() : undefined}
        onOpenChange={(open) => {
          if (!open && syncSetupPending) {
            setSyncSetupPending(false)
          }
          setSyncSetupOpen(open)
        }}
        onComplete={handleSyncSetupComplete}
      />
    </SignInModalContext.Provider>
  )
}
