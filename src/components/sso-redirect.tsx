/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useEffect, useEffectEvent, useState } from 'react'
import { http } from '@/lib/http'
import { setAuthToken } from '@/lib/auth-token'
import { isSafeUrl, normalizeBackendUrl } from '@/lib/url-utils'
import { isTauri } from '@/lib/platform'
import { SsoCallbackError, startSsoFlowLoopback } from '@/lib/sso-loopback'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useAnonymousPromotionAnalytics } from '@/lib/analytics/use-anonymous-promotion-analytics'
import { useAuth } from '@/contexts'
import Loading from '@/loading'
import { Button } from '@/components/ui/button'

/**
 * In SSO mode (OIDC or SAML), redirects unauthenticated users to the backend's
 * SSO sign-in endpoint, which redirects to the identity provider.
 *
 * On Tauri desktop, uses the system browser + loopback server pattern instead
 * of navigating the webview (WKWebView drops cookies during cross-origin redirects).
 */
const SsoRedirect = () => {
  const cloudUrl = useLocalSettingsStore((s) => s.cloudUrl)
  const localMode = useLocalSettingsStore((s) => s.localMode)
  const authClient = useAuth()
  const { data: session, isPending } = authClient.useSession()
  const analytics = useAnonymousPromotionAnalytics()
  const [status, setStatus] = useState<'waiting-for-session' | 'redirecting' | 'error'>('waiting-for-session')
  const [retryKey, setRetryKey] = useState(0)
  const normalizedCloudUrl = normalizeBackendUrl(cloudUrl)
  // A signed-out session becomes pending again on reconnect. Only wait for its
  // first resolution; background refetches must not restart an active sign-in.
  const isSessionReady = status !== 'waiting-for-session' || !isPending

  const redirectToSso = useEffectEvent(async (signal: AbortSignal) => {
    const baseUrl = normalizedCloudUrl.replace(/\/v1$/, '')
    try {
      // AuthGate already resolved this session on normal entry. Direct visits
      // wait below, so analytics never adds another request before sign-in.
      await analytics.captureAnonymousSession(authClient, session)
      if (signal.aborted) {
        return
      }

      // Tauri desktop: use system browser + loopback server (RFC 8252)
      if (isTauri()) {
        analytics.persistForSso()
        const token = await startSsoFlowLoopback(baseUrl)
        if (signal.aborted) {
          return
        }
        if (token) {
          setAuthToken(token, cloudUrl)
          useLocalSettingsStore.getState().setLocalSetting('syncSetupPending', true)
          window.location.replace('/')
        } else {
          setStatus('error') // timeout
        }
        return
      }

      // Web: redirect the browser to the IdP
      const data = await http
        .post(`${baseUrl}/v1/api/auth/sign-in/sso`, {
          json: {
            providerId: 'sso',
            callbackURL: window.location.origin + '/',
            errorCallbackURL: window.location.origin + '/sso-error',
          },
          credentials: 'include',
          signal,
        })
        .json<{ url: string }>()

      if (signal.aborted) {
        return
      }

      if (!isSafeUrl(data.url)) {
        console.error('SSO redirect blocked: unsafe URL', data.url)
        setStatus('error')
        return
      }

      // Persist only the conversion marker before the browser navigates away.
      analytics.persistForSso()
      useLocalSettingsStore.getState().setLocalSetting('syncSetupPending', true)
      window.location.href = data.url
    } catch (err) {
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return
      }
      if (err instanceof SsoCallbackError) {
        window.location.replace(`/sso-error?error=${encodeURIComponent(err.code)}`)
        return
      }
      console.error('SSO redirect failed:', err)
      setStatus('error')
    }
  })

  useEffect(() => {
    if (!isSessionReady) {
      return
    }
    setStatus('redirecting')
    const abortController = new AbortController()
    void redirectToSso(abortController.signal)

    return () => abortController.abort()
  }, [normalizedCloudUrl, retryKey, isSessionReady])

  if (status === 'error') {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="text-[length:var(--font-size-body)] text-muted-foreground">
          <Trans>
            Unable to connect to the identity provider. Check your network connection and SSO configuration.
          </Trans>
        </p>
        <button
          type="button"
          onClick={() => setRetryKey((k) => k + 1)}
          className="h-[var(--touch-height-default)] rounded-lg bg-primary px-4 text-[length:var(--font-size-body)] text-primary-foreground"
        >
          <Trans>Try again</Trans>
        </button>
        {localMode && (
          <Button variant="outline" onClick={() => window.location.replace('/')}>
            <Trans>Continue locally</Trans>
          </Button>
        )}
      </div>
    )
  }

  return <Loading />
}

export default SsoRedirect
