/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getIntegrationCredentials } from '@/dal/integrations'
import { saveGoogleMcpConnection } from '@/dal/google-mcp'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getIntegrationRelayUrl } from '@/lib/integration-oauth-client'
import { fetchGoogleRelayConfig, type GoogleRelayConfig } from './consent'
import { googleIssuer, googleTokenEndpoint } from './endpoints'

/** What the old Google integration asked for. Recorded so status can tell which products need a new consent. */
export const legacyGoogleScope = [
  'email',
  'profile',
  'openid',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.readonly',
].join(' ')

type MigrateOptions = {
  fetchConfig?: (relayUrl: string) => Promise<GoogleRelayConfig>
  /** Aborts when the identity that started the migration signs out; nothing is saved after that. */
  signal?: AbortSignal
}

/**
 * Moves a token saved by the old Google integration onto the built-in Google MCP servers,
 * keeping the account connected. Both flows use the relay's client, so the token refreshes
 * through the same relay. It carries the old, narrower scopes: products that need more show
 * Reconnect in Settings. Saving removes the legacy row. Throws when the relay can't be read,
 * and does nothing when the server enables no product: the legacy row then stays for a later
 * launch. Skips the save when a consent or disconnect replaced the row while the relay was
 * read. Returns whether a legacy connection was moved.
 *
 * Temporary: remove once `MIN_APP_VERSION` is past the release that ships the built-in Google
 * servers, when no supported client can still hold a legacy row.
 */
export const migrateLegacyGoogleConnection = async (
  db: AnyDrizzleDatabase,
  { fetchConfig = fetchGoogleRelayConfig, signal }: MigrateOptions = {},
): Promise<boolean> => {
  const legacy = await getIntegrationCredentials(db, 'google')
  if (!legacy) {
    return false
  }
  const { credentials } = legacy
  const oauthRelayUrl = credentials.oauthRelayUrl ?? getIntegrationRelayUrl()
  const { clientId, services } = await fetchConfig(oauthRelayUrl)
  if (services.length === 0) {
    return false
  }
  return saveGoogleMcpConnection(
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
    { enabled: legacy.enabled, signal, legacyAccessToken: credentials.access_token },
  )
}
