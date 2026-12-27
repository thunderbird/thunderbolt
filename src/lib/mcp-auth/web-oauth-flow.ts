/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  registerClient,
  selectResourceURL,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  AuthorizationServerMetadata,
  OAuthClientInformation,
  OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { openUrl as tauriOpenUrl } from '@tauri-apps/plugin-opener'
import { v4 as uuidv4 } from 'uuid'
import { setMcpServerCredentials, type McpOAuthClientAuthMethod, type McpServerCredentials } from '@/dal/mcp-secrets'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { isMobile as isMobilePlatform, isTauri as isTauriPlatform } from '@/lib/platform'
import type { McpAuthActionability } from './auth-decision'
import { cimdClientMetadataAvailable, createMcpOAuthClientProvider } from './oauth-client-provider'
import { i18n } from '@/i18n'
import { validateMcpOAuthCallback } from './callback-validation'
import { startMcpOAuthLoopback } from './mcp-oauth-loopback'
import { currentOAuthReturnPath } from '@/lib/oauth-return-route'
import { abandonedFlowMs, clearMcpOAuthState, getMcpOAuthState, setMcpOAuthState } from './mcp-oauth-state'
import { getIntegrationRelayUrl } from '@/lib/integration-oauth-client'
import { backendOAuthRelay, type OAuthRelay } from './oauth-relay'
import { findPreregisteredClient, isSameIssuer } from './preregistered-clients'

/** Verified HTTPS App Link / Universal Link the mobile system browser returns to. */
const mobileRedirectUri = 'https://app.thunderbolt.io/oauth/callback'

/** Web OAuth callback route registered in `src/app.tsx`. */
const webCallbackPath = '/oauth/callback'

/** Reserve the desktop flow while the loopback server starts and before the handshake is saved. */
let desktopLoopbackInProgress = false

/** SDK auth helpers, injectable for tests. */
export type WebOAuthDeps = {
  discoverOAuthProtectedResourceMetadata?: typeof discoverOAuthProtectedResourceMetadata
  discoverAuthorizationServerMetadata?: typeof discoverAuthorizationServerMetadata
  registerClient?: typeof registerClient
  startAuthorization?: typeof startAuthorization
  exchangeAuthorization?: typeof exchangeAuthorization
  /** Token operations for pre-registered clients, whose secret only the backend relay holds. */
  relay?: OAuthRelay
  /** Relay a new pre-registered authorization goes through; defaults to the integrations relay. */
  getRelayUrl?: () => string
}

/** Platform predicates + browser opener, injectable for tests. */
export type PlatformDeps = {
  isTauri?: typeof isTauriPlatform
  isMobile?: typeof isMobilePlatform
  openUrl?: typeof tauriOpenUrl
  startMcpOAuthLoopback?: typeof startMcpOAuthLoopback
}

/**
 * Computes the OAuth redirect URI for the platforms that authorize via a fixed
 * callback URL: web uses the app-origin callback route, Tauri mobile uses the
 * verified App Link / Universal Link. Desktop never calls this — it authorizes
 * against the loopback `http://localhost:PORT` URI learned at runtime.
 *
 * @param origin - The app origin (e.g. `window.location.origin`).
 * @param platform - Platform predicates, injectable for tests.
 * @returns The redirect URI to register and authorize with.
 */
export const computeMcpOAuthRedirectUri = (
  origin: string,
  platform: { isTauri: typeof isTauriPlatform; isMobile: typeof isMobilePlatform } = {
    isTauri: isTauriPlatform,
    isMobile: isMobilePlatform,
  },
): string => {
  if (platform.isTauri() && platform.isMobile()) {
    return mobileRedirectUri
  }
  return `${origin}${webCallbackPath}`
}

/**
 * Probes whether a remote MCP server is OAuth-eligible: true when RFC 9728
 * Protected Resource Metadata is discoverable (the SDK falls back to
 * `/.well-known/oauth-protected-resource` when no `resource_metadata` header is
 * present). The SDK's `discoverOAuthProtectedResourceMetadata` resolves on a
 * valid document and throws on 404 / no metadata, so a resolved promise is the
 * "this server supports OAuth" signal. Used by the Add dialog to decide whether
 * an empty-credential 401 should offer "Add & Authorize" rather than a generic
 * failure. Discovery failures (no metadata, network) deliberately resolve to
 * `false` — the dialog then shows a plain connection failure.
 */
export const isOAuthServer = async (
  serverUrl: string,
  fetchFn: FetchLike,
  deps: WebOAuthDeps = {},
): Promise<boolean> => {
  const discover = deps.discoverOAuthProtectedResourceMetadata ?? discoverOAuthProtectedResourceMetadata
  try {
    const prm = await discover(serverUrl, undefined, fetchFn)
    return !!prm.authorization_servers?.[0]
  } catch {
    return false
  }
}

/**
 * Discovers the authorization server for an MCP resource server following
 * RFC 9728 (Protected Resource Metadata) → RFC 8414 (AS Metadata), validating
 * the discovered `issuer` matches the URL it was fetched from. Refuses servers
 * that don't advertise PKCE S256 (`code_challenge_methods_supported`).
 */
const discoverServer = async (
  serverUrl: string,
  fetchFn: FetchLike,
  deps: WebOAuthDeps,
): Promise<{
  authorizationServerUrl: string
  metadata: AuthorizationServerMetadata
  resourceMetadata: OAuthProtectedResourceMetadata
  scope?: string
}> => {
  const discover = deps.discoverOAuthProtectedResourceMetadata ?? discoverOAuthProtectedResourceMetadata
  const discoverAs = deps.discoverAuthorizationServerMetadata ?? discoverAuthorizationServerMetadata

  const prm = await discover(serverUrl, undefined, fetchFn)
  const authorizationServerUrl = prm.authorization_servers?.[0]
  if (!authorizationServerUrl) {
    throw new Error('MCP server did not advertise an authorization server.')
  }

  const metadata = await discoverAs(authorizationServerUrl, { fetchFn })
  if (!metadata) {
    throw new Error('Could not discover authorization server metadata.')
  }
  if (!isSameIssuer(metadata.issuer, authorizationServerUrl)) {
    throw new Error('Authorization server issuer mismatch — discovery rejected.')
  }
  if (!metadata.code_challenge_methods_supported?.includes('S256')) {
    throw new Error('Authorization server does not support PKCE S256.')
  }

  // RFC 9728: request the scopes the resource advertises (space-delimited). A
  // scope-gated server issues a token authorized for nothing without this — e.g.
  // Metabase gates every MCP tool behind an `agent:*` scope, so an unscoped token
  // makes `tools/list` return empty. `undefined` when none are advertised, which
  // omits the `scope` parameter and preserves behavior for non-gated servers.
  const scope = prm.scopes_supported?.join(' ') || undefined

  return { authorizationServerUrl, metadata, resourceMetadata: prm, scope }
}

/**
 * Classifies how a remote MCP server can authenticate, for the Add dialog's
 * empty-credential 401 path. PRM presence alone (`isOAuthServer`) is NOT enough:
 * a server can publish RFC 9728 metadata yet have an authorization server that
 * supports neither Dynamic Client Registration (`registration_endpoint`) nor CIMD
 * (e.g. GitHub) — the SDK cannot obtain a client there, so `startMcpOAuthFlow`
 * would throw. Those servers need a static token instead of an Authorize prompt,
 * unless the app has a pre-registered client for that server (`findPreregisteredClient`).
 *  - `authorizable`: a usable client path (DCR, CIMD with a hosted client-metadata
 *    document, or a pre-registered client) → offer "Add & Authorize".
 *  - `token-only`: OAuth advertised (PRM) but the AS is unusable for client
 *    registration → the user must supply a PAT / API key.
 *  - `none`: no OAuth discoverable → a plain connection failure.
 */
export const classifyMcpServerAuth = async (
  serverUrl: string,
  fetchFn: FetchLike,
  deps: WebOAuthDeps = {},
  cimdAvailable: boolean = cimdClientMetadataAvailable(),
): Promise<McpAuthActionability> => {
  try {
    const { metadata } = await discoverServer(serverUrl, fetchFn, deps)
    const dcr = !!metadata.registration_endpoint
    const cimd = metadata.client_id_metadata_document_supported === true && cimdAvailable
    const hasPreregisteredClient = !!findPreregisteredClient(metadata.issuer, serverUrl)
    return dcr || cimd || hasPreregisteredClient ? 'authorizable' : 'token-only'
  } catch {
    // The AS could not be discovered/validated (no PRM, no AS, issuer mismatch, or
    // no PKCE S256). If OAuth was at least advertised via PRM the server still
    // wants a token; otherwise it's a plain failure.
    return (await isOAuthServer(serverUrl, fetchFn, deps)) ? 'token-only' : 'none'
  }
}

/**
 * Reads the optional RFC 9207 `authorization_response_iss_parameter_supported`
 * flag. The SDK's AS metadata schema is `passthrough`, so this field is present
 * at runtime when advertised but is not part of the static type.
 */
const issParameterSupported = (metadata: AuthorizationServerMetadata): boolean =>
  (metadata as { authorization_response_iss_parameter_supported?: boolean })
    .authorization_response_iss_parameter_supported === true

/** Prefer public-client PKCE, while supporting servers that issue DCR client secrets. */
const clientAuthMethod = (metadata: AuthorizationServerMetadata): McpOAuthClientAuthMethod => {
  const supported = metadata.token_endpoint_auth_methods_supported
  if (!supported?.length || supported.includes('none')) {
    return 'none'
  }
  if (supported.includes('client_secret_post')) {
    return 'client_secret_post'
  }
  if (supported.includes('client_secret_basic')) {
    return 'client_secret_basic'
  }
  throw new Error('The authorization server does not support a compatible client authentication method.')
}

const knownClientAuthMethods: readonly string[] = ['none', 'client_secret_post', 'client_secret_basic']

/** Whether the app supports the supplied client authentication method. */
const isClientAuthMethod = (method: string): method is McpOAuthClientAuthMethod =>
  knownClientAuthMethods.includes(method)

/** Validate the auth method the server registered (RFC 7591 §3.2.1 lets it differ from the one requested). */
const registeredClientAuthMethod = (
  method: string,
  metadata: AuthorizationServerMetadata,
): McpOAuthClientAuthMethod => {
  const supported = metadata.token_endpoint_auth_methods_supported
  if (!isClientAuthMethod(method) || (supported?.length && !supported.includes(method))) {
    throw new Error('The authorization server registered an unsupported client authentication method.')
  }
  return method
}

/** A client as the handshake carries it; a pre-registered client has no auth method, as only its relay uses the token endpoint. */
type McpClientInformation = OAuthClientInformation & { token_endpoint_auth_method?: McpOAuthClientAuthMethod }

type SaveCredentials = (credentials: Extract<McpServerCredentials, { type: 'oauth' }>) => Promise<void>

type StartArgs = {
  saveCredentials?: SaveCredentials
  signal?: AbortSignal
  db: AnyDrizzleDatabase
  serverId: string
  serverUrl: string
  fetchFn: FetchLike
  origin?: string
  isBackendConnected?: () => boolean
  /**
   * Scopes to request instead of the server's own set, for one consent that covers several
   * servers behind the same authorization server (the built-in Google products).
   */
  scope?: string
  /** Built-in integration starting this flow; its callback then routes through that integration. */
  integration?: string
}

type AuthorizationAttempt = StartArgs & { stateNonce: string }

/** Outcome of `startMcpOAuthFlow`: the page either navigates away or the desktop loopback completed inline. */
export type StartMcpOAuthResult = { status: 'redirected' } | { status: 'completed' }

/**
 * Refuses to start while a desktop flow or a fresh flow for a different server is pending. The
 * handshake lives in one shared slot, so a concurrent Authorize (another card or
 * tab) would clobber an in-flight flow and make both fail with a misleading CSRF
 * error on callback. A stale (abandoned) handshake is allowed to be replaced.
 */
const assertNoConcurrentFlow = (serverId: string): void => {
  const pending = getMcpOAuthState()
  if (
    desktopLoopbackInProgress ||
    (pending.serverId &&
      pending.serverId !== serverId &&
      pending.startedAt !== null &&
      Date.now() - pending.startedAt < abandonedFlowMs)
  ) {
    throw new Error('Another MCP authorization is already in progress — finish or cancel it first.')
  }
}

/**
 * Obtains a client for an authorization server the app has no pre-registered client for:
 * CIMD when the AS advertises it and a client-metadata URL is set (backend-connected), DCR
 * otherwise. The SDK applies the same precedence in `auth()`; this mirrors it for the
 * surgical flow.
 */
const registerDynamicClient = async ({
  authorizationServerUrl,
  metadata,
  provider,
  scope,
  fetchFn,
  register,
}: {
  authorizationServerUrl: string
  metadata: AuthorizationServerMetadata
  provider: ReturnType<typeof createMcpOAuthClientProvider>
  scope: string | undefined
  fetchFn: FetchLike
  register: typeof registerClient
}): Promise<McpClientInformation> => {
  const clientMetadataUrl = provider.clientMetadataUrl
  if (metadata.client_id_metadata_document_supported === true && clientMetadataUrl) {
    return { client_id: clientMetadataUrl, token_endpoint_auth_method: 'none' }
  }
  if (!metadata.registration_endpoint) {
    // No usable client-registration path (no DCR, no CIMD) — e.g. GitHub. OAuth
    // can't obtain a client here, so surface the actionable next step instead of a
    // cryptic registration failure (mirrors `classifyMcpServerAuth`'s token-only case).
    throw new Error('This server requires a personal access token. Add it as the credential to connect.')
  }
  const requestedAuthMethod = clientAuthMethod(metadata)
  const registration = await register(authorizationServerUrl, {
    metadata,
    clientMetadata: { ...provider.clientMetadata, token_endpoint_auth_method: requestedAuthMethod },
    scope,
    fetchFn,
  })
  const tokenEndpointAuthMethod = registeredClientAuthMethod(
    registration.token_endpoint_auth_method ?? requestedAuthMethod,
    metadata,
  )
  if (tokenEndpointAuthMethod !== 'none' && !registration.client_secret) {
    throw new Error('The authorization server did not issue the required client secret.')
  }
  return { ...registration, token_endpoint_auth_method: tokenEndpointAuthMethod }
}

/**
 * Discovers the AS, obtains a client (pre-registered via the backend relay, else
 * mode-aware CIMD/DCR), builds the PKCE authorization URL with a CSRF `state` nonce
 * + RFC 8707 `resource`, and persists the in-flight handshake pinned to the redirect
 * URI it was built with. Shared by every platform; only how the resulting URL is
 * opened differs.
 */
const prepareAuthorization = async (
  {
    db,
    serverId,
    serverUrl,
    fetchFn,
    origin,
    isBackendConnected,
    scope: scopeOverride,
    integration,
    signal,
    stateNonce,
  }: AuthorizationAttempt,
  redirectUri: string,
  deps: WebOAuthDeps,
): Promise<{ authorizationUrl: URL }> => {
  const returnTo = currentOAuthReturnPath()
  const register = deps.registerClient ?? registerClient
  const start = deps.startAuthorization ?? startAuthorization
  const relay = deps.relay ?? backendOAuthRelay
  const getRelayUrl = deps.getRelayUrl ?? getIntegrationRelayUrl

  signal?.throwIfAborted()
  const {
    authorizationServerUrl,
    metadata,
    resourceMetadata,
    scope: advertisedScope,
  } = await discoverServer(serverUrl, fetchFn, deps)
  signal?.throwIfAborted()

  const provider = createMcpOAuthClientProvider({ serverId, serverUrl, db, origin, redirectUri, isBackendConnected })
  const resource = await selectResourceURL(serverUrl, provider, resourceMetadata)
  signal?.throwIfAborted()

  const preregistered = findPreregisteredClient(metadata.issuer, serverUrl)
  const relayRoute = preregistered && { client: preregistered, relayUrl: getRelayUrl() }
  const scope = scopeOverride ?? preregistered?.scope ?? advertisedScope

  // The new client_id rides in the handshake; writing it to the stored credential now would pair it with
  // the old refresh token if the user abandons the flow, breaking every refresh until remove + re-add.
  const clientInformation: McpClientInformation = relayRoute
    ? { client_id: await relay.getClientId(relayRoute.relayUrl, relayRoute.client.relayProvider, signal) }
    : await registerDynamicClient({ authorizationServerUrl, metadata, provider, scope, fetchFn, register })
  signal?.throwIfAborted()

  // Persist the handshake (issuer + redirect + client_id + nonce + the discovered
  // AS) BEFORE building the authorization URL so the provider's state()/
  // saveCodeVerifier hooks read a consistent record, and it survives the redirect.
  // Pinning authorizationServerUrl + metadata here is what lets the callback skip
  // re-discovery and exchange the code against the AS we actually authorized with.
  setMcpOAuthState({
    returnTo,
    serverId,
    serverUrl,
    resource: resource?.href,
    stateNonce,
    issuer: metadata.issuer,
    redirectUrl: provider.redirectUrl,
    clientInfo: JSON.stringify(clientInformation),
    authorizationServerUrl,
    metadata: JSON.stringify(metadata),
    oauthRelayUrl: relayRoute?.relayUrl ?? null,
    integration: integration ?? null,
    startedAt: Date.now(),
  })

  const { authorizationUrl, codeVerifier } = await start(authorizationServerUrl, {
    metadata,
    clientInformation,
    redirectUrl: provider.redirectUrl,
    scope,
    state: stateNonce,
    resource,
  })
  for (const [key, value] of Object.entries(relayRoute?.client.extraAuthorizationParams ?? {})) {
    authorizationUrl.searchParams.set(key, value)
  }

  signal?.throwIfAborted()
  if (getMcpOAuthState().stateNonce !== stateNonce) {
    throw new DOMException('Authorization was replaced by a newer attempt.', 'AbortError')
  }
  setMcpOAuthState({ codeVerifier })
  return { authorizationUrl }
}

/**
 * Begins the OAuth flow for an MCP server, branching per platform:
 *
 * - **Web**: full-page redirect to the AS (`window.location.assign`); the
 *   callback returns to the page's OAuth effect → `{ status: 'redirected' }`.
 * - **Mobile (Tauri)**: opens the system browser to the AS with the verified
 *   App Link redirect URI (never navigates the webview); the deep-link listener
 *   delivers the callback → `{ status: 'redirected' }`.
 * - **Desktop (Tauri)**: runs an in-house loopback flow inline — discovers,
 *   obtains a client for `http://localhost:PORT`, persists the handshake, opens the
 *   browser, awaits the loopback callback, then completes the exchange inline via
 *   `completeMcpOAuthFlow` → `{ status: 'completed' }`.
 */
export const startMcpOAuthFlow = async (
  args: StartArgs,
  deps: WebOAuthDeps = {},
  platform: PlatformDeps = {},
): Promise<StartMcpOAuthResult> => {
  const isTauri = platform.isTauri ?? isTauriPlatform
  const isMobile = platform.isMobile ?? isMobilePlatform
  const openUrl = platform.openUrl ?? tauriOpenUrl
  const runLoopback = platform.startMcpOAuthLoopback ?? startMcpOAuthLoopback

  args.signal?.throwIfAborted()
  assertNoConcurrentFlow(args.serverId)
  const attempt = { ...args, stateNonce: uuidv4() }

  try {
    if (isTauri() && !isMobile()) {
      return await startDesktopOAuthFlow(attempt, deps, { openUrl, runLoopback })
    }

    const origin = args.origin ?? window.location.origin
    const redirectUri = computeMcpOAuthRedirectUri(origin, { isTauri, isMobile })
    const { authorizationUrl } = await prepareAuthorization(attempt, redirectUri, deps)
    args.signal?.throwIfAborted()

    if (isTauri() && isMobile()) {
      // Open the system browser, never navigate the webview. The deep-link listener
      // delivers the callback to the page's existing OAuth effect.
      await openUrl(authorizationUrl.toString())
      return { status: 'redirected' }
    }

    // Web: full-page redirect via the provider's redirectToAuthorization.
    createMcpOAuthClientProvider({ ...args, redirectUri }).redirectToAuthorization(authorizationUrl)
    return { status: 'redirected' }
  } catch (error) {
    // `prepareAuthorization` persists the handshake before building the auth URL,
    // so a failure after that point (a throwing `startAuthorization`, a rejected
    // `openUrl`, etc.) would otherwise leave a stale single-flight slot that blocks
    // every other server's authorization for `abandonedFlowMs`. Clear it before
    // surfacing. Success paths never reach here — web/mobile need the handshake for
    // the callback, and desktop's `completeMcpOAuthFlow` already cleared it.
    if (getMcpOAuthState().stateNonce === attempt.stateNonce) {
      clearMcpOAuthState()
    }
    throw error
  }
}

/**
 * Desktop inline OAuth: starts the loopback server to learn the `localhost:PORT`
 * redirect URI, prepares the authorization (discovery + client + handshake) against
 * it, opens the browser, awaits the loopback callback, then completes the exchange
 * inline. A module-level guard covers the pre-handshake loopback window.
 */
const startDesktopOAuthFlow = async (
  args: AuthorizationAttempt,
  deps: WebOAuthDeps,
  { openUrl, runLoopback }: { openUrl: typeof tauriOpenUrl; runLoopback: typeof startMcpOAuthLoopback },
): Promise<StartMcpOAuthResult> => {
  const { db, serverId, fetchFn } = args
  desktopLoopbackInProgress = true
  try {
    const callback = await runLoopback({
      signal: args.signal,
      buildAuthorizationUrl: async (redirectUri) => {
        const { authorizationUrl } = await prepareAuthorization(args, redirectUri, deps)
        args.signal?.throwIfAborted()
        return authorizationUrl
      },
      deps: { openUrl },
    })

    if (!callback) {
      // Timed out — the user never finished. Clear the pending handshake so a
      // retry isn't blocked by the single-flight guard.
      throw new Error('Authorization timed out — please try again.')
    }

    if (callback.error) {
      throw new Error(callback.error)
    }
    if (!callback.code) {
      throw new Error('Authorization was cancelled.')
    }

    args.signal?.throwIfAborted()
    await completeMcpOAuthFlow(
      {
        db,
        serverId,
        code: callback.code,
        returnedState: callback.state,
        returnedIss: callback.iss,
        fetchFn,
        saveCredentials: args.saveCredentials,
        signal: args.signal,
      },
      deps,
    )
    return { status: 'completed' }
  } finally {
    desktopLoopbackInProgress = false
  }
}

type CompleteArgs = {
  saveCredentials?: SaveCredentials
  signal?: AbortSignal
  db: AnyDrizzleDatabase
  serverId: string
  code: string
  returnedState: string | null | undefined
  returnedIss: string | null | undefined
  fetchFn: FetchLike
}

/**
 * Consume the pending handshake, validate state and issuer, then exchange the code
 * with the recorded authorization server, PKCE verifier, redirect URI, and resource.
 * A failed exchange requires a new authorization.
 */
export const completeMcpOAuthFlow = async (
  { db, serverId, code, returnedState, returnedIss, fetchFn, saveCredentials, signal }: CompleteArgs,
  deps: WebOAuthDeps = {},
): Promise<void> => {
  signal?.throwIfAborted()
  const handshake = getMcpOAuthState()
  if (handshake.serverId !== serverId) {
    throw new Error('OAuth callback did not match the pending authorization.')
  }
  // Clear before the network exchange: the handshake is single-use, so a
  // concurrent callback can't replay the authorization code.
  clearMcpOAuthState()

  // Reuse the AS pinned at start. A malicious resource server can vary its PRM
  // between start and callback, so re-discovering here would let it redirect the
  // code + PKCE verifier exchange to an endpoint it controls. Only fall back to
  // re-discovery for a handshake recorded before pinning existed, and even then
  // reject any issuer drift before touching the token endpoint.
  const { authorizationServerUrl, metadata } =
    handshake.authorizationServerUrl && handshake.metadata
      ? {
          authorizationServerUrl: handshake.authorizationServerUrl,
          metadata: JSON.parse(handshake.metadata) as AuthorizationServerMetadata,
        }
      : await (async () => {
          const discovered = await discoverServer(handshake.serverUrl ?? '', fetchFn, deps)
          if (handshake.issuer && !isSameIssuer(discovered.metadata.issuer, handshake.issuer)) {
            throw new Error('Authorization server changed between start and callback — authorization rejected.')
          }
          return discovered
        })()

  const validation = validateMcpOAuthCallback({
    returnedState,
    returnedIss,
    storedNonce: handshake.stateNonce,
    storedIssuer: handshake.issuer,
    issParameterSupported: issParameterSupported(metadata),
  })
  if (!validation.ok) {
    // Resolved here rather than carried as a descriptor: this is an async flow and
    // the snapshot is taken while the user is looking at the screen (see AGENTS.md).
    throw new Error(i18n._(validation.reason))
  }

  const { clientInfo, codeVerifier, redirectUrl, serverUrl, oauthRelayUrl } = handshake
  const preregistered = serverUrl ? findPreregisteredClient(metadata.issuer, serverUrl) : undefined
  const relayRoute = preregistered && oauthRelayUrl ? { client: preregistered, relayUrl: oauthRelayUrl } : undefined
  // A pre-registered client's code can only be exchanged through the relay pinned at start.
  if (!clientInfo || !codeVerifier || !redirectUrl || !serverUrl || (preregistered && !relayRoute)) {
    throw new Error('OAuth handshake is incomplete — restart the authorization.')
  }

  const clientInformation = JSON.parse(clientInfo) as McpClientInformation
  const relay = deps.relay ?? backendOAuthRelay
  const exchange = deps.exchangeAuthorization ?? exchangeAuthorization
  const resource = handshake.resource ? new URL(handshake.resource) : resourceUrlFromServerUrl(serverUrl)

  signal?.throwIfAborted()
  const tokens = relayRoute
    ? await relay.exchangeCode(
        relayRoute.relayUrl,
        relayRoute.client.relayProvider,
        { code, codeVerifier, redirectUri: redirectUrl },
        signal,
      )
    : await exchange(authorizationServerUrl, {
        metadata,
        clientInformation,
        authorizationCode: code,
        codeVerifier,
        redirectUri: redirectUrl,
        resource,
        fetchFn,
      })

  signal?.throwIfAborted()
  const save = saveCredentials ?? ((credentials) => setMcpServerCredentials(db, serverId, credentials))
  await save({
    type: 'oauth',
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : undefined,
    clientId: clientInformation.client_id,
    clientSecret: clientInformation.client_secret,
    tokenEndpointAuthMethod: clientInformation.token_endpoint_auth_method,
    issuer: metadata.issuer,
    tokenEndpoint: metadata.token_endpoint,
    resource: resource.href,
    scope: tokens.scope,
    approvedUrl: serverUrl,
    ...(relayRoute && { oauthRelayUrl: relayRoute.relayUrl }),
  })
}
