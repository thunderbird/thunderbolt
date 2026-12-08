/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { describe, expect, it } from 'bun:test'
import { MisconfiguredOAuthError } from '@/lib/auth'
import { HttpError } from '@/lib/http'
import { createBackendOAuthRelay } from './oauth-relay'

const relayUrl = 'https://relay.example.com/v1'

type RelayRequest = { method: string; url: string; body: unknown; signal: AbortSignal }

/** A relay that answers every request with `response` and records what it was sent. */
const relayAnswering = (response: () => Response) => {
  const requests: RelayRequest[] = []
  const relay = createBackendOAuthRelay(async (input, init) => {
    const request = new Request(input, init)
    requests.push({
      method: request.method,
      url: request.url,
      body: request.method === 'GET' ? null : await request.json(),
      signal: request.signal,
    })
    return response()
  })
  return { relay, requests }
}

const googleTokens = {
  access_token: 'access',
  refresh_token: null,
  expires_in: 3599,
  token_type: 'Bearer',
  scope: null,
}

describe('createBackendOAuthRelay', () => {
  it("reads the deployment's public client ID, forwarding the caller signal", async () => {
    const { relay, requests } = relayAnswering(() => Response.json({ client_id: 'google-client', configured: true }))
    const controller = new AbortController()

    expect(await relay.getClientId(relayUrl, 'google', controller.signal)).toBe('google-client')
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([`GET ${relayUrl}/auth/google/config`])
    controller.abort()
    expect(requests[0].signal.aborted).toBe(true)
  })

  it('names the missing backend setting when the deployment has no Google client', async () => {
    const noClient = relayAnswering(() => Response.json({ client_id: '', configured: false }))
    await expect(noClient.relay.getClientId(relayUrl, 'google')).rejects.toMatchObject({
      name: 'MisconfiguredOAuthError',
      missing: 'both',
    })

    const noSecret = relayAnswering(() => Response.json({ client_id: 'google-client', configured: false }))
    const error = await noSecret.relay.getClientId(relayUrl, 'google').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(MisconfiguredOAuthError)
    expect(error).toMatchObject({ missing: 'secret' })
  })

  it('exchanges a code with its PKCE verifier and redirect URI, dropping the fields the provider left out', async () => {
    const { relay, requests } = relayAnswering(() => Response.json(googleTokens))
    const controller = new AbortController()

    const tokens = await relay.exchangeCode(
      relayUrl,
      'google',
      { code: 'the-code', codeVerifier: 'the-verifier', redirectUri: 'http://localhost:17421' },
      controller.signal,
    )

    expect(tokens).toEqual({ access_token: 'access', token_type: 'Bearer', expires_in: 3599 })
    expect(requests).toMatchObject([
      {
        method: 'POST',
        url: `${relayUrl}/auth/google/exchange`,
        body: { code: 'the-code', code_verifier: 'the-verifier', redirect_uri: 'http://localhost:17421' },
      },
    ])
    controller.abort()
    expect(requests[0].signal.aborted).toBe(true)
  })

  it('refreshes with the refresh token, keeping a rotated one and forwarding the caller signal', async () => {
    const { relay, requests } = relayAnswering(() =>
      Response.json({ ...googleTokens, refresh_token: 'rotated', scope: 'openid' }),
    )
    const controller = new AbortController()

    const tokens = await relay.refresh(relayUrl, 'google', 'the-refresh-token', controller.signal)

    expect(tokens).toEqual({
      access_token: 'access',
      token_type: 'Bearer',
      expires_in: 3599,
      refresh_token: 'rotated',
      scope: 'openid',
    })
    expect(requests).toMatchObject([
      { method: 'POST', url: `${relayUrl}/auth/google/refresh`, body: { refresh_token: 'the-refresh-token' } },
    ])
    controller.abort()
    expect(requests[0].signal.aborted).toBe(true)
  })

  it('reports a refresh token the provider rejected (the relay answers 400) as an invalid grant', async () => {
    const { relay } = relayAnswering(() => Response.json({ error: 'rejected' }, { status: 400 }))

    await expect(relay.refresh(relayUrl, 'google', 'revoked')).rejects.toBeInstanceOf(InvalidGrantError)
  })

  it('leaves a relay outage as the HTTP error, so the refresh stays retryable', async () => {
    const { relay } = relayAnswering(() => new Response(null, { status: 502 }))

    await expect(relay.refresh(relayUrl, 'google', 'the-refresh-token')).rejects.toBeInstanceOf(HttpError)
  })
})
