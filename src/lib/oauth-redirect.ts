/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isMobile, isTauri } from '@/lib/platform'

/** The hosted callback: the mobile App Link, and the desktop relay to the loopback listener. */
export const mobileOAuthRedirectUri = 'https://app.thunderbolt.io/oauth/callback'

/**
 * Determines the correct OAuth redirect URI based on the platform
 *
 * - Web: Uses the web callback route at the current origin
 * - Mobile (iOS/Android): Uses App Link / Universal Link (https://app.thunderbolt.io/oauth/callback)
 * - Desktop (Tauri): Uses local webview callback
 *
 * @returns The appropriate redirect URI for the current platform
 */
export const getOAuthRedirectUri = (): string => {
  if (!isTauri()) {
    return window.location.origin + '/oauth/callback'
  }

  if (isMobile()) {
    // Mobile: Use App Link / Universal Link (verified HTTPS domain)
    return mobileOAuthRedirectUri
  }

  return window.location.origin + '/oauth-callback.html'
}
