/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Navigate, Outlet, useLocation } from 'react-router'

import Loading from '@/loading'
import { BrowserCheck } from './browser-check'
import { useAuthGate, type AuthRequirement } from './use-auth-gate'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useConfigStore } from '@/api/config-store'

type AuthGateProps = {
  /** What auth state is required to access child routes */
  require: AuthRequirement
}

/**
 * Route guard that controls access based on authentication state.
 * Use as a layout route element to wrap protected route groups.
 *
 * The gate decides redirect targets internally from `VITE_AUTH_MODE` and the
 * `VITE_AUTH_ENABLE_ANONYMOUS` / `VITE_BYPASS_WAITLIST` overlays — no caller
 * configuration needed. With `VITE_CAPTCHA_PROVIDER=altcha` the anonymous
 * sign-in first shows a browser check while it solves the captcha.
 *
 * @example
 * // Require authentication — redirects to /sso-redirect (SSO mode) or /sign-in (consumer mode),
 * // or auto-creates an anonymous session when `VITE_AUTH_ENABLE_ANONYMOUS=true` on a bypass-waitlist
 * // / PR-preview deployment.
 * <Route element={<AuthGate require="authenticated" />}>
 *   <Route path="/" element={<Layout />} />
 * </Route>
 *
 * @example
 * // Require unauthenticated — redirects to / if already logged in.
 * <Route element={<AuthGate require="unauthenticated" />}>
 *   <Route path="sign-in" element={<AccountEntryLayout />} />
 * </Route>
 */
export const AuthGate = ({ require }: AuthGateProps) => {
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const localMode = useLocalSettingsStore((state) => state.localMode)
  useConfigStore((state) => state.config.authMode)
  if (require === 'authenticated' && (!cloudUrl || localMode)) {
    return <Outlet />
  }
  return <ConnectedAuthGate require={require} />
}

const ConnectedAuthGate = ({ require }: AuthGateProps) => {
  const state = useAuthGate(require, useLocation().search)

  // The first standalone email submission creates a client whose session starts pending.
  // Keep its form mounted while that initial check runs or it cancels its own request.
  const connecting = useLocalSettingsStore((state) => state.localMode && !state.serverHasAuthenticated)
  if (state.status === 'loading' && !(require === 'unauthenticated' && connecting)) {
    return <Loading />
  }
  if (state.status === 'verifying') {
    return <BrowserCheck />
  }
  if (state.status === 'verification-failed') {
    return <BrowserCheck onRetry={state.retry} />
  }
  if (state.status === 'redirect') {
    return (
      <>
        <Loading />
        <Navigate to={state.to} replace />
      </>
    )
  }

  return <Outlet />
}
