/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getMcpServerCredentials, setMcpServerCredentials } from '@/dal/mcp-secrets'
import { mcpServersTable } from '@/db/tables'
import { getDb } from '@/db/database'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { createMcpOAuthClientProvider } from './oauth-client-provider'
import { setMcpOAuthState } from './mcp-oauth-state'

const origin = 'https://app.example.com'
const serverId = 'server-1'
const serverUrl = 'https://mcp.example.com/mcp/'

const makeProvider = (isBackendConnected: boolean, url = serverUrl) =>
  createMcpOAuthClientProvider({
    serverId,
    serverUrl: url,
    db: getDb(),
    origin,
    isBackendConnected: () => isBackendConnected,
  })

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('McpOAuthClientProvider', () => {
  beforeEach(async () => {
    await resetTestDatabase()
    await getDb().insert(mcpServersTable).values({ id: serverId, name: 'MCP', url: serverUrl })
    localStorage.clear()
  })

  describe('clientMetadata', () => {
    it('advertises a public client with the app-origin callback', () => {
      const metadata = makeProvider(true).clientMetadata
      expect(metadata.redirect_uris).toEqual([`${origin}/oauth/callback`])
      expect(metadata.token_endpoint_auth_method).toBe('none')
      expect(metadata.grant_types).toEqual(['authorization_code', 'refresh_token'])
      expect(metadata.response_types).toEqual(['code'])
    })

    it('defaults the redirect URI to the app-origin callback when none is injected', () => {
      expect(makeProvider(true).redirectUrl).toBe(`${origin}/oauth/callback`)
    })

    it('uses an injected redirect URI (e.g. the desktop loopback) for both redirectUrl and redirect_uris', () => {
      const provider = createMcpOAuthClientProvider({
        serverId,
        serverUrl,
        db: getDb(),
        origin,
        redirectUri: 'http://localhost:17421',
        isBackendConnected: () => false,
      })
      expect(provider.redirectUrl).toBe('http://localhost:17421')
      expect(provider.clientMetadata.redirect_uris).toEqual(['http://localhost:17421'])
    })
  })

  describe('clientMetadataUrl (CIMD disabled)', () => {
    it('returns undefined when backend-connected (CIMD not yet hosted)', () => {
      expect(makeProvider(true).clientMetadataUrl).toBeUndefined()
    })

    it('returns undefined in standalone (DCR fallback)', () => {
      expect(makeProvider(false).clientMetadataUrl).toBeUndefined()
    })
  })

  describe('tokens round-trip via mcp_secrets', () => {
    it('returns undefined when no oauth credentials exist', async () => {
      expect(await makeProvider(true).tokens()).toBeUndefined()
    })

    it('saveTokens then tokens preserves access/refresh/scope and reconstructs expires_in', async () => {
      const provider = makeProvider(true)
      await provider.saveTokens({
        access_token: 'access-1',
        token_type: 'Bearer',
        refresh_token: 'refresh-1',
        scope: 'read write',
        expires_in: 3600,
      })

      const stored = await getMcpServerCredentials(getDb(), serverId)
      expect(stored?.type).toBe('oauth')
      if (stored?.type !== 'oauth') {
        throw new Error('expected oauth credentials')
      }
      expect(stored.approvedUrl).toBe(serverUrl)
      expect(stored.access_token).toBe('access-1')
      expect(stored.refresh_token).toBe('refresh-1')
      expect(stored.scope).toBe('read write')
      expect(stored.expires_at).toBeGreaterThan(Date.now())

      expect(await makeProvider(true, 'https://other.example/mcp').tokens()).toBeUndefined()
      const tokens = await makeProvider(true).tokens()
      expect(tokens?.access_token).toBe('access-1')
      expect(tokens?.refresh_token).toBe('refresh-1')
      expect(tokens?.scope).toBe('read write')
      // ~3600s reconstructed from the stored expires_at.
      expect(tokens?.expires_in).toBeGreaterThan(3500)
      expect(tokens?.expires_in).toBeLessThanOrEqual(3600)
    })

    it('preserves the prior refresh_token when a refresh omits one', async () => {
      const provider = makeProvider(true)
      await provider.saveTokens({ access_token: 'a1', token_type: 'Bearer', refresh_token: 'r1' })
      await provider.saveTokens({ access_token: 'a2', token_type: 'Bearer' })

      const stored = await getMcpServerCredentials(getDb(), serverId)
      if (stored?.type !== 'oauth') {
        throw new Error('expected oauth credentials')
      }
      expect(stored.access_token).toBe('a2')
      expect(stored.refresh_token).toBe('r1')
    })

    it('enriches a fresh token blob with the AS binding from the in-flight handshake', async () => {
      setMcpOAuthState({
        serverId,
        serverUrl,
        issuer: 'https://auth.example.com',
        metadata: JSON.stringify({ token_endpoint: 'https://auth.example.com/token' }),
        clientInfo: JSON.stringify({ client_id: 'handshake-client' }),
      })

      await makeProvider(true).saveTokens({ access_token: 'access-1', token_type: 'Bearer' })

      const stored = await getMcpServerCredentials(getDb(), serverId)
      if (stored?.type !== 'oauth') {
        throw new Error('expected oauth credentials')
      }
      expect(stored.issuer).toBe('https://auth.example.com')
      expect(stored.tokenEndpoint).toBe('https://auth.example.com/token')
      expect(stored.clientId).toBe('handshake-client')
    })

    it.each([null, { serverId: 'other', serverUrl }, { serverId, serverUrl: 'https://other.example/mcp' }])(
      'omits registration details without a matching handshake (%j)',
      async (pending) => {
        if (pending) {
          setMcpOAuthState({
            ...pending,
            issuer: 'https://other.example',
            clientInfo: JSON.stringify({ client_id: 'other-client', client_secret: 'other-secret' }),
          })
        }
        await makeProvider(true).saveTokens({ access_token: 'access-1', token_type: 'Bearer' })

        const stored = await getMcpServerCredentials(getDb(), serverId)
        if (stored?.type !== 'oauth') {
          throw new Error('expected oauth credentials')
        }
        expect(stored.issuer).toBeUndefined()
        expect(stored.tokenEndpoint).toBeUndefined()
        expect(stored.clientId).toBeUndefined()
        expect(stored.clientSecret).toBeUndefined()
      },
    )

    it('tolerates a handshake with null metadata (no token endpoint)', async () => {
      setMcpOAuthState({ serverId, serverUrl, issuer: 'https://auth.example.com', metadata: null })

      await makeProvider(true).saveTokens({ access_token: 'access-1', token_type: 'Bearer' })

      const stored = await getMcpServerCredentials(getDb(), serverId)
      if (stored?.type !== 'oauth') {
        throw new Error('expected oauth credentials')
      }
      expect(stored.issuer).toBe('https://auth.example.com')
      expect(stored.tokenEndpoint).toBeUndefined()
    })

    it('keeps an existing blob binding on refresh even after the handshake is cleared', async () => {
      // Mirrors the authoritative blob `completeMcpOAuthFlow` writes; the handshake
      // is already cleared by the time a later refresh calls saveTokens.
      await setMcpServerCredentials(getDb(), serverId, {
        type: 'oauth',
        access_token: 'a1',
        approvedUrl: serverUrl,
        issuer: 'https://kept.example.com',
        tokenEndpoint: 'https://kept.example.com/token',
        clientId: 'kept-client',
      })

      await makeProvider(true).saveTokens({ access_token: 'a2', token_type: 'Bearer' })

      const stored = await getMcpServerCredentials(getDb(), serverId)
      if (stored?.type !== 'oauth') {
        throw new Error('expected oauth credentials')
      }
      expect(stored.access_token).toBe('a2')
      expect(stored.issuer).toBe('https://kept.example.com')
      expect(stored.tokenEndpoint).toBe('https://kept.example.com/token')
      expect(stored.clientId).toBe('kept-client')
    })
  })

  describe('clientInformation (DCR client_id, per-AS)', () => {
    it('returns undefined before registration', async () => {
      expect(await makeProvider(true).clientInformation()).toBeUndefined()
    })

    it('reads the client_id persisted with a completed authorization', async () => {
      await setMcpServerCredentials(getDb(), serverId, {
        type: 'oauth',
        approvedUrl: serverUrl,
        access_token: 'a1',
        clientId: 'dcr-client-1',
      })

      expect((await makeProvider(true).clientInformation())?.client_id).toBe('dcr-client-1')
      expect(await makeProvider(true, 'https://other.example/mcp').clientInformation()).toBeUndefined()
    })
  })

  describe('codeVerifier / state round-trip via the handshake', () => {
    it('saveCodeVerifier then codeVerifier round-trips', async () => {
      const provider = makeProvider(true)
      await provider.saveCodeVerifier('verifier-123')
      expect(await provider.codeVerifier()).toBe('verifier-123')
    })

    it('codeVerifier throws when none was saved', async () => {
      await expect(makeProvider(true).codeVerifier()).rejects.toThrow(/saveCodeVerifier/)
    })

    it('state reads the persisted CSRF nonce', async () => {
      setMcpOAuthState({ stateNonce: 'nonce-abc' })
      expect(await makeProvider(true).state()).toBe('nonce-abc')
    })

    it('state throws when no nonce is persisted', async () => {
      await expect(makeProvider(true).state()).rejects.toThrow(/nonce/)
    })
  })
})
