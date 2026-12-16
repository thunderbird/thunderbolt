/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { useState } from 'react'
import { useAuth } from '@/contexts/auth-context'
import { useHttpClient } from '@/contexts/http-client-context'
import { thunderboltCloudUrl } from '@/lib/constants'
import { isSsoMode } from '@/lib/auth-mode'
import { getAuthToken } from '@/lib/auth-token'
import { createAuthenticatedClient } from '@/lib/http'
import { fetch } from '@/lib/fetch'
import {
  canChangeServer,
  connectToServer,
  disconnectUnclaimedServer,
  normalizeServerUrl,
  ServerVersionUnsupportedError,
} from '@/lib/server-connection'
import { getLocalSetting, isCurrentServer } from '@/stores/local-settings-store'
import { useAccountEntryState } from '@/account-entry/use-account-entry-state'

/** Uses Cloud for new installs and preserves the server of an already configured device. */
export const useAccountConnectionState = (
  connect = connectToServer,
  options: { onSignInSuccess?: () => void } = {},
) => {
  const { t } = useLingui()
  const authClient = useAuth()
  const httpClient = useHttpClient()
  const [error, setError] = useState<string | null>(null)
  const prepareSignIn = async (signal: AbortSignal) => {
    setError(null)
    try {
      const current = getLocalSetting('cloudUrl')
      const target = current || normalizeServerUrl(thunderboltCloudUrl)
      if (!current) {
        await connect(target, undefined, signal)
      }
      signal.throwIfAborted()
      if (isSsoMode()) {
        window.location.assign('/sso-redirect')
        return null
      }
      // The provider may not have rendered the newly connected server yet.
      return current
        ? httpClient
        : createAuthenticatedClient(target, getAuthToken, { fetch, isCurrent: () => isCurrentServer(target) })
    } catch (cause) {
      if (!signal.aborted) {
        setError(
          cause instanceof ServerVersionUnsupportedError
            ? t`Update Thunderbolt before connecting to this server.`
            : t`Couldn't connect. Please try again.`,
        )
      }
      return null
    }
  }
  const waitlist = useAccountEntryState({ authClient, onSuccess: options.onSignInSuccess, prepareSignIn })
  const isBusy =
    waitlist.state.status === 'joining' ||
    waitlist.state.status === 'resending' ||
    waitlist.state.status === 'verifying' ||
    waitlist.state.passkeyPending
  const canGoBack =
    waitlist.state.status === 'checkEmail' ||
    waitlist.state.status === 'resending' ||
    waitlist.state.status === 'verifying'

  /** Leave pending account setup without changing a server that owns account data. */
  const leaveSignIn = () => {
    if (isBusy) {
      return
    }
    if (canChangeServer()) {
      disconnectUnclaimedServer()
    }
    waitlist.actions.reset()
    setError(null)
  }
  /** Return from a result to the email form before the wizard moves back. */
  const goBack = (): boolean => {
    if (!canGoBack) {
      return isBusy
    }
    if (waitlist.actions.reset()) {
      setError(null)
    }
    return true
  }
  return { waitlist, error, isBusy, canGoBack, goBack, leaveSignIn }
}
