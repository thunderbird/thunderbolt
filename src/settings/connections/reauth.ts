/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isGoogleMcpServerId } from '@/integrations/google-mcp/services'
import { McpOAuthNeedsReauthError } from '@/lib/mcp-auth/ensure-valid-token'
import { isUnauthorizedError } from '@/lib/mcp-unauthorized-error'

/**
 * True when an MCP connection error is the "token refresh failed, needs a fresh
 * authorization" signal. `defaultCreateClient` resolves the OAuth token BEFORE
 * constructing the client, so this error surfaces raw (un-wrapped) on the
 * provider's `server.error`.
 */
export const isNeedsReauthError = (err: unknown): boolean => err instanceof McpOAuthNeedsReauthError

/**
 * Whether the Google connection needs a new consent: a product's token failed to refresh, or
 * Google rejected it outright (401). The Google rows are hidden, so the Google card is the only
 * place either can show Reconnect.
 */
export const googleNeedsReauth = (servers: readonly { id: string; error?: unknown }[]): boolean =>
  servers.some(
    (server) =>
      isGoogleMcpServerId(server.id) && (isNeedsReauthError(server.error) || isUnauthorizedError(server.error)),
  )
