/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { deleteIntegrationCredentials, getIntegrationCredentials } from '@/dal/integrations'
import { saveGoogleMcpConnection } from '@/dal/google-mcp'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getIntegrationRelayUrl } from '@/lib/integration-oauth-client'
import { fetchGoogleRelayConfig, type GoogleRelayConfig } from './connect'
import { googleIssuer } from './endpoints'

/** What the old Google integration asked for. Recorded so status can tell which products need a new consent. */
export const legacyGoogleScope = [
  'email',
  'profile',
  'openid',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.readonly',
].join(' ')

const googleTokenEndpoint = 'https://oauth2.googleapis.com/token'

/**
 * Moves a token saved by the old Google integration onto the built-in Google MCP servers,
 * keeping the account connected. Both flows use the relay's client, so the token refreshes
 * through the same relay. It carries the old, narrower scopes: products that need more show
 * Reconnect in Settings. Throws when the relay can't be read; the legacy row then stays put
 * for the next launch. Returns whether a legacy connection was found and moved.
 */
export const migrateLegacyGoogleConnection = async (
  db: AnyDrizzleDatabase,
  fetchConfig: (relayUrl: string) => Promise<GoogleRelayConfig> = fetchGoogleRelayConfig,
): Promise<boolean> => {
  const legacy = await getIntegrationCredentials(db, 'google')
  if (!legacy) {
    return false
  }
  const { credentials } = legacy
  const oauthRelayUrl = credentials.oauthRelayUrl ?? getIntegrationRelayUrl()
  const { clientId, services } = await fetchConfig(oauthRelayUrl)
  await saveGoogleMcpConnection(
    db,
    services,
    {
      type: 'oauth',
      access_token: credentials.access_token,
      refresh_token: credentials.refresh_token || undefined,
      expires_at: credentials.expires_at,
      clientId,
      issuer: googleIssuer,
      tokenEndpoint: googleTokenEndpoint,
      scope: legacyGoogleScope,
      oauthRelayUrl,
      ...(credentials.profile && { profile: { email: credentials.profile.email, name: credentials.profile.name } }),
    },
    { enabled: legacy.enabled },
  )
  await deleteIntegrationCredentials(db, 'google')
  return true
}
