/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OAuthProvider } from '@/lib/auth'
import type { ReactNode } from 'react'
import type { GoogleProductError } from './reauth'

/**
 * A pre-baked (non-MCP) connection shown at the top of the Connections list:
 * the built-in Thunderbolt tools plus the Google/Microsoft OAuth integrations.
 */
export type Integration = {
  id: string
  name: string
  provider: 'thunderbolt-pro' | OAuthProvider
  connectLabel: string
  icon: ReactNode
  isEnabled: boolean
  isConnected: boolean
  userEmail?: string
  /** Connected, but the account must consent again (missing scopes or a rejected token). */
  needsReconnect?: boolean
  /** Products that failed to connect for a reason a new consent cannot fix (Google only). */
  productErrors?: GoogleProductError[]
}
