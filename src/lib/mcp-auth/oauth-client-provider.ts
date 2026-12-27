/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getAppName } from '@/lib/branding-selectors'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformation, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import {
  getMcpServerCredentialsFor,
  saveMcpAuthorizationCredentials,
  type McpOAuthClientAuthMethod,
} from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { computeEffectiveProxyEnabled } from '@/lib/proxy-fetch'
import { getMcpOAuthState, setMcpOAuthState } from './mcp-oauth-state'

/** Path the OAuth callback route is registered at (`src/app.tsx`). */
const oauthCallbackPath = '/oauth/callback'

/** Parses a JSON string, returning undefined for null/empty/invalid input instead of throwing. */
const parseJson = <T>(raw: string | null): T | undefined => {
  if (!raw) {
    return undefined
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

/** Enable CIMD once a stable production HTTPS origin hosts the client metadata document. */
const cimdEnabled = false

/** Well-known location the AS fetches to read this client's metadata (SEP-991 / CIMD). */
const clientMetadataPath = '/.well-known/oauth-client-metadata'

/**
 * Whether the CIMD client-metadata document is available to advertise as a
 * client_id. Server-independent (depends only on the `cimdEnabled` master switch
 * + backend connectivity), so callers without a server row — e.g. the Add dialog's
 * actionability probe — can consult it. Mirrors `clientMetadataUrl !== undefined`.
 */
export const cimdClientMetadataAvailable = (
  isBackendConnected: () => boolean = () => computeEffectiveProxyEnabled(),
): boolean => cimdEnabled && isBackendConnected()

type CreateProviderArgs = {
  serverId: string
  serverUrl: string
  db: AnyDrizzleDatabase
  /**
   * App origin used to build `redirect_uri`.
   * Defaults to `window.location.origin`; injectable for tests.
   */
  origin?: string
  /**
   * Explicit redirect URI to register and authorize with. The caller computes it
   * per-platform (web callback route, mobile app-link, or desktop loopback
   * `http://localhost:PORT`). Defaults to `${origin}${oauthCallbackPath}` to
   * preserve the web behavior when not provided.
   */
  redirectUri?: string
  /** Predicate for "backend-connected"; defaults to the proxy-mode check. Injectable for tests. */
  isBackendConnected?: () => boolean
}

/**
 * Local MCP credentials belong to one server and URL. The PKCE verifier and CSRF
 * nonce live in localStorage so the authorization can resume after a redirect.
 */
class McpOAuthClientProvider implements OAuthClientProvider {
  private readonly signal = getIdentitySignal()
  private readonly serverId: string
  private readonly serverUrl: string
  private readonly db: AnyDrizzleDatabase
  private readonly origin: string
  private readonly redirectUri: string | undefined
  private readonly isBackendConnected: () => boolean

  constructor(
    args: Required<Pick<CreateProviderArgs, 'serverId' | 'serverUrl' | 'db'>> & {
      origin: string
      redirectUri?: string
      isBackendConnected: () => boolean
    },
  ) {
    this.serverId = args.serverId
    this.serverUrl = args.serverUrl
    this.db = args.db
    this.origin = args.origin
    this.redirectUri = args.redirectUri
    this.isBackendConnected = args.isBackendConnected
  }

  get redirectUrl(): string {
    return this.redirectUri ?? `${this.origin}${oauthCallbackPath}`
  }

  /** Advertise the hosted client metadata document when CIMD is available. */
  get clientMetadataUrl(): string | undefined {
    if (!cimdClientMetadataAvailable(this.isBackendConnected)) {
      return undefined
    }
    return `${this.origin}${clientMetadataPath}`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      // Shown on the server's consent screen; only new registrations pick up a changed name.
      client_name: getAppName(),
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }
  }

  async clientInformation(): Promise<
    (OAuthClientInformation & { token_endpoint_auth_method?: McpOAuthClientAuthMethod }) | undefined
  > {
    const cred = await getMcpServerCredentialsFor(this.db, this.serverId, this.serverUrl)
    if (cred?.type !== 'oauth' || !cred.clientId) {
      return undefined
    }
    return {
      client_id: cred.clientId,
      client_secret: cred.clientSecret,
      token_endpoint_auth_method: cred.tokenEndpointAuthMethod,
    }
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const cred = await getMcpServerCredentialsFor(this.db, this.serverId, this.serverUrl)
    if (cred?.type !== 'oauth' || !cred.access_token) {
      return undefined
    }
    return {
      access_token: cred.access_token,
      token_type: 'Bearer',
      refresh_token: cred.refresh_token,
      scope: cred.scope,
      ...(cred.expires_at !== undefined && {
        expires_in: Math.max(0, Math.round((cred.expires_at - Date.now()) / 1000)),
      }),
    }
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const existing = await getMcpServerCredentialsFor(this.db, this.serverId, this.serverUrl)
    const base = existing?.type === 'oauth' ? existing : { type: 'oauth' as const, access_token: '' }
    await saveMcpAuthorizationCredentials(
      this.db,
      this.serverId,
      this.serverUrl,
      {
        ...this.bindingFromHandshake(),
        ...base,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? base.refresh_token,
        expires_at: tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : base.expires_at,
        scope: tokens.scope ?? base.scope,
      },
      this.signal,
    )
  }

  /** Read registration details only from this server's pending authorization. */
  private bindingFromHandshake() {
    const handshake = getMcpOAuthState()
    if (handshake.serverId !== this.serverId || handshake.serverUrl !== this.serverUrl) {
      return undefined
    }
    const metadata = parseJson<{ token_endpoint?: string }>(handshake.metadata)
    const client = parseJson<OAuthClientInformation & { token_endpoint_auth_method?: McpOAuthClientAuthMethod }>(
      handshake.clientInfo,
    )
    return {
      issuer: handshake.issuer ?? undefined,
      tokenEndpoint: metadata?.token_endpoint,
      clientId: client?.client_id,
      clientSecret: client?.client_secret,
      tokenEndpointAuthMethod: client?.token_endpoint_auth_method,
      resource: handshake.resource,
    }
  }

  async state(): Promise<string> {
    const handshake = getMcpOAuthState()
    if (!handshake.stateNonce) {
      throw new Error('state() called before the OAuth handshake nonce was persisted')
    }
    return handshake.stateNonce
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    setMcpOAuthState({ codeVerifier })
  }

  async codeVerifier(): Promise<string> {
    const handshake = getMcpOAuthState()
    if (!handshake.codeVerifier) {
      throw new Error('codeVerifier() called before saveCodeVerifier')
    }
    return handshake.codeVerifier
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    // Replace, not assign: Safari keeps an assigned-away page in its back-forward cache with the local
    // database still open, so the callback page could not open it.
    window.location.replace(authorizationUrl.toString())
  }
}

/**
 * Builds the MCP OAuth client provider for a server, threading the on-device db
 * and the mode-aware backend predicate.
 */
export const createMcpOAuthClientProvider = (args: CreateProviderArgs): McpOAuthClientProvider =>
  new McpOAuthClientProvider({
    serverId: args.serverId,
    serverUrl: args.serverUrl,
    db: args.db,
    origin: args.origin ?? window.location.origin,
    redirectUri: args.redirectUri,
    isBackendConnected: args.isBackendConnected ?? (() => computeEffectiveProxyEnabled()),
  })

export { McpOAuthClientProvider }
