/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import { defaultGoogleMcpServices } from '@shared/google-mcp-services'
import { MisconfiguredOAuthError } from '@/lib/auth'
import { createIntegrationOAuthClient } from '@/lib/integration-oauth-client'
import { getMcpOAuthState, isIntegrationMcpOAuthCallback } from '@/lib/mcp-auth/mcp-oauth-state'
import { googleConnectionId, resolveGoogleMcpServices, type GoogleMcpService } from './services'

/*
 * The light half of the Google consent: the relay's config, callback routing and the errors the
 * UI translates. The flow itself (`connect.ts`) pulls in the MCP OAuth stack and is loaded only
 * when a consent starts or returns, keeping it out of the app's entry bundle.
 */

export type GoogleRelayConfig = { clientId: string; services: GoogleMcpService[] }

/**
 * Reads the deployment's Google client and the Workspace products it enabled
 * (`GOOGLE_MCP_SERVICES`) from its relay. A backend older than the built-in Google servers
 * sends no product list; it gets the backend's own default rather than none.
 */
export const fetchGoogleRelayConfig = async (relayUrl: string): Promise<GoogleRelayConfig> => {
  const config = await createIntegrationOAuthClient(relayUrl)
    .get('auth/google/config')
    .json<{ client_id: string; configured: boolean; mcp_services?: string[] }>()
  if (!config.configured) {
    throw new MisconfiguredOAuthError('google', config.client_id === '' ? 'both' : 'secret')
  }
  return {
    clientId: config.client_id,
    services: resolveGoogleMcpServices(config.mcp_services ?? defaultGoogleMcpServices),
  }
}

export type GoogleOAuthCallback = { code?: string; state?: string; iss?: string; error?: string }

/** True when an OAuth callback belongs to the pending Google consent. */
export const isGoogleMcpCallback = (callback: GoogleOAuthCallback): boolean =>
  isIntegrationMcpOAuthCallback({ code: callback.code, state: callback.state, error: callback.error }) &&
  getMcpOAuthState().integration === googleConnectionId

type GoogleConnectFailure = 'no-products' | 'declined' | 'failed'

const failureMessages: Record<GoogleConnectFailure, string> = {
  'no-products': 'This server has no Google products enabled',
  declined: 'Google authorization was declined',
  failed: 'Google authorization failed',
}

/** A Google consent that could not start or finish. Its message stays English; the UI translates the reason. */
export class GoogleConnectError extends Error {
  constructor(readonly reason: GoogleConnectFailure) {
    super(failureMessages[reason])
    this.name = 'GoogleConnectError'
  }
}

const failureDescriptors: Record<GoogleConnectFailure, MessageDescriptor> = {
  'no-products': msg`This server has no Google products enabled.`,
  declined: msg`Google authorization was declined.`,
  failed: msg`Google authorization failed. Please try again.`,
}

/** The user-facing message for a {@link GoogleConnectError}, resolved by the caller at the display boundary. */
export const getGoogleConnectErrorMessage = (error: unknown): MessageDescriptor | null =>
  error instanceof GoogleConnectError ? failureDescriptors[error.reason] : null
