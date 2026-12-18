/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getMcpOAuthState, isMcpOAuthCallback, type OAuthCallbackParams } from '@/lib/mcp-auth/mcp-oauth-state'
import { oauthReturnPath } from '@/lib/oauth-return-route'
import { isOnboardingSearchAuthorization } from '@/providers/authorization-draft'
import { getOAuthState, type ReturnContext } from '@/lib/oauth-state'
import { desktopScheme, newChatIfMissingState, parseDesktopChatLink } from '@/lib/desktop-chat-link'
import { isSafeRelativePath } from '@/lib/safe-relative-path'
import { isTauri } from '@/lib/platform'
import { captureTinfoilMobileReturn } from '@/lib/tinfoil-mobile-auth'
import { captureOtariMobileReturn } from '@/lib/otari-browser-auth'
import { useCreateNewChat } from '@/hooks/use-create-new-chat'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'

type DeepLinkHandler = (urls: string[]) => void | Promise<void>

type OAuthCallbackData = {
  code: string | null
  state: string | null
  error: string | null
  /** RFC 9207 issuer identifier. Used by the MCP callback handler; ignored by integrations. */
  iss: string | null
}

type VerifyLinkData = {
  email: string
  otp: string
  challengeToken?: string
}

type NavigateTarget = {
  path: string
  oauth?: OAuthCallbackData
  verifyLink?: VerifyLinkData
}

/**
 * Determines the navigation target based on OAuth return context.
 *
 * An MCP OAuth callback is routed by handshake ownership (nonce match, or an
 * otherwise-unattributable error redirect while an MCP handshake is pending —
 * see `isMcpOAuthCallback`), not the shared `oauth_flow_state` return-context
 * slot — so a concurrent integrations flow can't misroute it. Everything else
 * falls through to the integrations return-context routing.
 *
 * Exported for testing. `isMcpCallback` is injectable so the routing decision can
 * be exercised without touching localStorage.
 */
export const determineNavigationTarget = (
  oauthReturnContext: ReturnContext | null,
  oauth: OAuthCallbackData,
  isMcpCallback: (callback: OAuthCallbackParams) => boolean = isMcpOAuthCallback,
): NavigateTarget => {
  if (isMcpCallback(oauth)) {
    return { path: oauthReturnPath(getMcpOAuthState().returnTo), oauth }
  }

  if (isSafeRelativePath(oauthReturnContext)) {
    return { path: oauthReturnPath(oauthReturnContext), oauth }
  }

  if (oauthReturnContext === 'onboarding') {
    return { path: '/chats/new', oauth }
  }

  // Everything else (including the 'integrations' context) lands on the
  // connections page — integrations live there.
  return { path: '/settings/connections', oauth }
}

/**
 * Parses OAuth callback parameters from a deep link URL
 * Exported for testing
 */
export const parseOAuthCallback = (url: URL): OAuthCallbackData | null => {
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'app.thunderbolt.io' ||
    !url.pathname.startsWith('/oauth/callback')
  ) {
    return null
  }

  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const error = url.searchParams.get('error')
  const errorDescription = url.searchParams.get('error_description')
  const iss = url.searchParams.get('iss')

  return {
    code,
    state,
    error: errorDescription || error,
    iss,
  }
}

/**
 * Parses verify link callback parameters from a deep link URL
 * The URL contains email and otp params which are used to verify via emailOtp sign-in
 * Exported for testing
 */
export const parseVerifyLinkCallback = (url: URL): VerifyLinkData | null => {
  if (url.protocol !== 'https:' || url.hostname !== 'app.thunderbolt.io' || !url.pathname.startsWith('/auth/verify')) {
    return null
  }

  const email = url.searchParams.get('email')
  const otp = url.searchParams.get('otp')

  if (!email || !otp) {
    return null
  }

  return { email, otp, challengeToken: url.searchParams.get('challengeToken') ?? undefined }
}

/** The link the Android home-screen widget opens (`NEW_CHAT_URL` in `AskWidgetProvider.kt`). */
const newChatWidgetUrl = 'thunderbolt://widget/new-chat'

/**
 * Whether a deep link is a home-screen widget tap asking for a new chat.
 * Any app or web page can open this link, so only the exact URL is accepted.
 * It is compared as a string because WebViews older than Chromium 130 parse
 * custom-scheme URLs without a host, which would leave `URL.hostname` empty.
 * Exported for testing
 */
export const isNewChatWidgetLink = (urlString: string): boolean => urlString === newChatWidgetUrl

const parseUrl = (urlString: string): URL | null => {
  try {
    return new URL(urlString)
  } catch {
    return null
  }
}

/** Lowercase hex SHA-256 of `value`, synchronous so the replay check stays synchronous. */
const sha256Hex = (value: string): string => bytesToHex(sha256(utf8ToBytes(value)))

/**
 * A deep link reduced to what can be kept without exposing credentials: its
 * scheme, host and path, the OAuth `state` (which `oauth-state.ts` already keeps
 * in localStorage), and for a magic-link verify URL a SHA-256 of its query.
 * That hash tells apart verify links that differ only in their code (the
 * backend reuses a challenge for a resent code), and it cannot be reversed or
 * guessed because the query includes the random `challengeToken`. Without that
 * token the email and short numeric OTP (`otpLength` in
 * `backend/src/auth/auth.ts`) could be brute-forced from a hash, so no other
 * link's query is hashed. Codes, OTPs, email addresses and tokens are never
 * stored as they arrived.
 */
const deepLinkFingerprint = (urlString: string): string => {
  const url = parseUrl(urlString)
  if (!url) {
    // Never fall back to the raw string, which could hold a credential.
    return 'unparseable'
  }
  const kept = new URLSearchParams()
  const state = url.searchParams.get('state')
  if (state) {
    kept.set('state', state)
  }
  if (url.searchParams.get('challengeToken')) {
    kept.set('query', sha256Hex(url.search))
  }
  const query = kept.toString()
  return `${url.protocol}//${url.host}${url.pathname}${query ? `?${query}` : ''}`
}

/**
 * Holds the fingerprints of the last batch of deep links this WebView acted
 * on. The deep-link plugin's `getCurrent()` keeps returning the most recent
 * link and never clears it, so a page reload would otherwise replay it, while
 * a different link that arrived during the reload must still be handled.
 * sessionStorage survives a reload but not a new app process, which is when
 * `getCurrent()` carries a genuinely new link. A repeat of an identical link
 * (a second widget tap) during a reload cannot be told apart and is skipped.
 */
const lastHandledDeepLinksKey = 'thunderbolt.deep-link.last-handled'

const batchFingerprint = (urls: string[]) => JSON.stringify(urls.map(deepLinkFingerprint))

const isLastHandledBatch = (urls: string[]) =>
  sessionStorage.getItem(lastHandledDeepLinksKey) === batchFingerprint(urls)

type DeepLinkDependencies = {
  isTauri?: typeof isTauri
  getCurrent?: typeof getCurrent
  onOpenUrl?: typeof onOpenUrl
}

/**
 * Hook to listen for deep links (App Links / Universal Links)
 * Handles OAuth callbacks when the app is opened via https://app.thunderbolt.io/oauth/callback,
 * and home-screen widget taps (`thunderbolt://widget/...`)
 *
 * @param handler Optional custom handler for deep links
 * @param dependencies Optional dependencies for testing (uses real implementations by default)
 */
export const useDeepLinkListener = (handler?: DeepLinkHandler, dependencies?: DeepLinkDependencies) => {
  const navigate = useNavigate()
  const createNewChat = useCreateNewChat({ source: 'widget' })

  // Use injected dependencies or fall back to real implementations
  const {
    isTauri: checkIsTauri = isTauri,
    getCurrent: getCurrentUrls = getCurrent,
    onOpenUrl: listenToOpenUrl = onOpenUrl,
  } = dependencies || {}

  useEffect(() => {
    if (!checkIsTauri()) {
      return
    }

    let unlisten: (() => void) | null = null
    let disposed = false
    const handledOAuthStates = new Set<string>()

    const setupListener = async () => {
      // Listen first so a warm return cannot fall between reading startup URLs and registration.
      const removeListener = await listenToOpenUrl(handleDeepLinks)
      if (disposed) {
        removeListener()
        return
      }
      unlisten = removeListener
      // Check if app was started via deep link
      const startUrls = await getCurrentUrls()
      if (!disposed && startUrls && startUrls.length > 0 && !isLastHandledBatch(startUrls)) {
        await handleDeepLinks(startUrls)
      }
    }

    const handleDeepLinks = async (urls: string[]) => {
      if (disposed) {
        return
      }
      sessionStorage.setItem(lastHandledDeepLinksKey, batchFingerprint(urls))
      const unhandledUrls: string[] = []

      for (const urlString of urls) {
        try {
          const url = new URL(urlString)

          // Web "Open in desktop app" hand-off. Any web page can launch this scheme, so it may only
          // ever open a chat route: every other thunderbolt:// link is dropped before the auth
          // handlers below, which are meant for the https app link alone.
          if (url.protocol === `${desktopScheme}:`) {
            const chatPath = parseDesktopChatLink(url)
            if (chatPath) {
              // A fresh request id starts a blank chat even when an unsent draft is already open. A saved
              // chat that has not synced yet opens once it arrives, else a new chat (see the hydrate hook).
              navigate(chatPath, {
                state: chatPath === '/chats/new' ? { newChatRequestId: uuidv7() } : newChatIfMissingState,
              })
            }
            continue
          }

          const state = url.searchParams.get('state')
          if (state && handledOAuthStates.has(state)) {
            continue
          }
          const tinfoilReturn = captureTinfoilMobileReturn(url)
          if (tinfoilReturn) {
            handledOAuthStates.add(tinfoilReturn.id)
            navigate('/oauth/tinfoil', { replace: true })
            continue
          }

          const otariReturn = captureOtariMobileReturn(url)
          if (otariReturn) {
            handledOAuthStates.add(otariReturn.id)
            // A short callback route remounts the owning setup screen even when it is already open.
            navigate('/oauth/otari', { replace: true })
            continue
          }

          // Handle OAuth callback deep links
          const oauthData = parseOAuthCallback(url)
          if (oauthData) {
            if (oauthData.state) {
              handledOAuthStates.add(oauthData.state)
            }
            // Get the return context from oauth-state (where mobile flow stores it)
            const oauthState = getOAuthState()
            const target = determineNavigationTarget(oauthState.returnContext, oauthData)
            const returnsToOnboarding = isMcpOAuthCallback(oauthData)
              ? isOnboardingSearchAuthorization()
              : oauthState.returnContext === 'onboarding'

            navigate(target.path, {
              state: {
                oauth: target.oauth,
                connectionOAuthReturn: returnsToOnboarding ? undefined : oauthData.state || 'oauth-return',
              },
              replace: true,
            })
            continue
          }

          // Handle verify link callback deep links (email + OTP from magic link)
          const verifyData = parseVerifyLinkCallback(url)
          if (verifyData) {
            // Navigate to the verify page with email, otp, and challengeToken params
            // The MagicLinkVerify component will use these to call emailOtp sign-in
            const params = new URLSearchParams({ email: verifyData.email, otp: verifyData.otp })
            if (verifyData.challengeToken) {
              params.set('challengeToken', verifyData.challengeToken)
            }
            navigate(`/auth/verify?${params.toString()}`, {
              replace: true,
            })
            continue
          }

          if (isNewChatWidgetLink(urlString)) {
            // The same new-chat path as the in-app button, which asks the composer to take focus.
            createNewChat()
            continue
          }

          // Collect unhandled URLs for custom handler
          unhandledUrls.push(urlString)
        } catch {
          // Authorization codes and provider error details must not reach logs.
          console.error('Failed to handle deep link')
        }
      }

      // Call custom handler only for unhandled URLs, once
      if (handler && unhandledUrls.length > 0) {
        await handler(unhandledUrls)
      }
    }

    void setupListener().catch(() => console.error('Failed to listen for deep links'))

    return () => {
      disposed = true
      if (unlisten) {
        unlisten()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}
